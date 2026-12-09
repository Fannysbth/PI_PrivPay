'use strict';
// `pnpm perf:run [options]` (M7-A): alternating runs of the k6 mixed scenario (tests/performance/mixed.k6.js) against the Compose
// stack, one mode at a time, with a FRESH stack per run (`down -v`, then `up`): the database is reset before every run
// (Metodologi D.5). k6 runs in a pinned image (scripts/perf/plan.cjs); nothing is installed on the host and no dependency is added.
//
// Each run writes one JSON file in docs/hasil/kinerja/<kesiapan|resmi>/ with the commit, mode, date, whether the tree was clean,
// the load parameters, the image versions, the k6 summary and CPU/memory per container from cAdvisor (through Prometheus).
// A run that does not have the Metodologi parameters is a READINESS run: its file says `official: false` and it makes no claim.
// The official run is `--official` (100 users, 60 s warm-up, 300 s, 5 repeats) and is refused with any other parameter.
//
//   --repeats N        pairs of runs (default 1)             --first baseline|proposed   which mode starts (default baseline)
//   --only <mode>      run one mode only, repeats times      --vus N --warmup 60s --duration 300s
//   --pace saturation|realistic   no pause between requests (default) or a random 0.5 to 1.5 s pause (M7-B); --official runs both, separately
//   --official         the Metodologi parameters; label `resmi`
//   --redo pace:run    M7-F (with --official only): redo that ONE official run, e.g. `--official --redo realistic:6`; the mode is the one the
//                      alternation gave that run. Move the failed file out of resmi/ first (it is never overwritten: a second file would get a time suffix).
//   --keep             leave the last stack running (default: `down -v` after each run)
//   --remote-k6        M7-D (N-61): k6 runs on a SECOND laptop (docs/hasil/kinerja/RUNBOOK-dua-mesin.md). The stack is also published on the one LAN
//                      address in PRIVPAY_LAN_IP (deploy/measure/compose.lan.yml: Kong and Keycloak only). M7-E: the runner prints ONE PowerShell
//                      command for B (k6, then an upload of k6-summary.json) and listens for that single PUT on PRIVPAY_LAN_IP:SUMMARY_UPLOAD_PORT
//                      (default 4444; scripts/perf/upload.cjs). Copying the file by hand to the printed folder still works.
//   --peer-ip IP       (with --remote-k6, required) the private IPv4 of B: the only address the upload listener accepts
//   --upload-timeout 15m   how long the listener stays open (default 15m)      --b-dir C:\k6test   folder on B (ca.crt, password, script, out)
// Safety: free memory is read before each run and every 5 s during it; at or below 0.5 GB the load is stopped and the run is
// written as `aborted`.
const { spawnSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { composeArgs, composeEnv, caFile, secretsDir } = require('../docker/compose.cjs');
const plan = require('./plan.cjs');
const upload = require('./upload.cjs');

const root = path.join(__dirname, '..', '..');
const GB = 1024 ** 3;
const ABORT_BELOW = 0.5 * GB;

function parse(argv) {
  const o = { repeats: 1, first: 'baseline', only: undefined, redo: undefined, vus: 10, warmup: '0s', duration: '60s', pace: 'saturation', official: false, keep: false, remote: false, peerIp: undefined, uploadTimeout: undefined, bDir: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--repeats') o.repeats = Number(next());
    else if (a === '--first') o.first = next();
    else if (a === '--only') o.only = next();
    else if (a === '--vus') o.vus = Number(next());
    else if (a === '--warmup') o.warmup = next();
    else if (a === '--duration') o.duration = next();
    else if (a === '--pace') o.pace = next();
    else if (a === '--official') o.official = true;
    else if (a === '--redo') o.redo = next();
    else if (a === '--keep') o.keep = true;
    else if (a === '--remote-k6') o.remote = true;
    else if (a === '--peer-ip') o.peerIp = next();
    else if (a === '--upload-timeout') o.uploadTimeout = next();
    else if (a === '--b-dir') o.bDir = next();
    else throw new RangeError(`unknown option ${a}`);
  }
  const given = argv.filter((a) => a.startsWith('--') && a !== '--official' && a !== '--redo' && a !== '--keep' && a !== '--remote-k6' && a !== '--peer-ip' && a !== '--upload-timeout' && a !== '--b-dir');
  if (o.official && given.length > 0) throw new RangeError('--official takes no other option (only --redo, --keep, --remote-k6, --peer-ip, --upload-timeout and --b-dir)');
  if (o.redo !== undefined && !o.official) throw new RangeError('--redo needs --official');
  if (o.redo !== undefined) plan.parseRedo(o.redo);
  if (!o.remote && (o.peerIp !== undefined || o.uploadTimeout !== undefined || o.bDir !== undefined)) throw new RangeError('--peer-ip, --upload-timeout and --b-dir need --remote-k6');
  if (o.remote) o.upload = upload.uploadSettings({ peerIp: o.peerIp, env: process.env, timeout: o.uploadTimeout, bDir: o.bDir });
  plan.pacesFor(false, o.pace);
  for (const key of ['repeats', 'vus']) {
    if (!Number.isInteger(o[key]) || o[key] < 1) throw new RangeError(`${key} must be a whole number`);
  }
  if (o.vus > 5000) throw new RangeError('vus is too large for the canary index range');
  plan.seconds(o.warmup);
  plan.seconds(o.duration);
  if (o.official) Object.assign(o, { vus: plan.OFFICIAL.vus, warmup: plan.OFFICIAL.warmup, duration: plan.OFFICIAL.duration, repeats: plan.OFFICIAL.repeats });
  return o;
}

const run = (cmd, args, options = {}) => spawnSync(cmd, args, { encoding: 'utf8', ...options });
const docker = (args) => {
  const done = run('docker', args);
  if (done.status !== 0) throw new Error(`docker ${args[0]} failed: ${(done.stderr || '').slice(0, 300)}`);
  return done.stdout;
};

/** The commit and whether the tree is clean; docs/hasil holds the results themselves and is not counted (as tests/measure/commit-info.ts). */
function commitInfo() {
  const git = (args) => {
    const done = run('git', args, { cwd: root });
    if (done.status !== 0) throw new Error(`git ${args[0]} failed; the commit of the run is unknown`);
    return done.stdout.trim();
  };
  return { commit: git(['rev-parse', 'HEAD']), treeClean: git(['status', '--porcelain', '--', '.', ':(exclude)docs/hasil']).length === 0 };
}

const LAN_FILE = path.join(root, 'deploy', 'measure', 'compose.lan.yml');
const FILES = ['-f', path.join(root, 'docs', 'postman', 'compose.postman.yml'), '-f', path.join(root, 'deploy', 'measure', 'compose.perf.yml'), '-f', path.join(root, 'deploy', 'compose', 'docker-compose.monitoring.yml'), '--profile', 'monitoring'];
const lanEnv = () => (process.env['PRIVPAY_LAN_IP'] === undefined ? {} : { PRIVPAY_LAN_IP: plan.assertLanIp(process.env['PRIVPAY_LAN_IP']) });
const composeEnvFor = (mode) => ({ ...composeEnv(mode), RATE_LIMIT_ENABLED: 'false', KONG_RATE_LIMIT_PER_MINUTE: '100000', COMPOSE_PARALLEL_LIMIT: '1' });
// The LAN file is read only for a remote-k6 run; `down` of the other mode needs no address because it removes containers, not ports.
// The address is validated and passed on only when the LAN file is in the set, so a stale PRIVPAY_LAN_IP cannot break an ordinary run or its cleanup.
const compose = (mode, rest, stdio = 'inherit', files = FILES) => run('docker', composeArgs(mode, [...files, ...rest]), { stdio, env: { ...composeEnvFor(mode), ...(files.includes(LAN_FILE) ? lanEnv() : {}) } });

function imageVersions(mode) {
  const names = docker(['ps', '--filter', `label=com.docker.compose.project=privpay-${mode}`, '--format', '{{.Names}}']).split('\n').filter(Boolean);
  const out = {};
  for (const line of docker(['inspect', '-f', '{{.Name}} {{.Config.Image}} {{.Image}}', ...names]).split('\n').filter(Boolean)) {
    const [name, image, id] = line.split(' ');
    out[name.replace(`/privpay-${mode}-`, '').replace(/-1$/, '')] = `${image} ${String(id).slice(0, 19)}`;
  }
  return out;
}

/** `atSeconds` (unix seconds) evaluates the query at that instant instead of now (M7-E: the window ends at k6.endedAt). */
function promQuery(mode, expr, label = plan.SERVICE_LABEL, atSeconds = undefined) {
  const url = `http://127.0.0.1:9090/api/v1/query?query=${encodeURIComponent(expr)}${atSeconds === undefined ? '' : `&time=${atSeconds.toFixed(3)}`}`;
  const body = JSON.parse(docker(['exec', `privpay-${mode}-prometheus-1`, 'wget', '-qO-', url]));
  const bySvc = {};
  for (const r of body.data.result) bySvc[r.metric[label]] = Number(r.value[1]);
  return bySvc;
}

function prometheusTargets(mode) {
  const body = JSON.parse(docker(['exec', `privpay-${mode}-prometheus-1`, 'wget', '-qO-', 'http://127.0.0.1:9090/api/v1/targets']));
  return body.data.activeTargets.map((t) => ({ job: t.labels.job, instance: t.labels.instance, health: t.health }));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** M7-E: Docker Desktop must be up BEFORE free memory is read (Docker takes several GB when it starts); waits at most 5 minutes. */
async function waitForDocker() {
  const end = Date.now() + 5 * 60 * 1000;
  while (run('docker', ['info'], { stdio: 'ignore', timeout: 10000 }).status !== 0) {
    if (Date.now() > end) return false;
    await sleep(5000);
  }
  return true;
}

async function oneRun(entry, o, label, outRoot) {
  const { mode } = entry;
  const started = new Date();
  const info = commitInfo();
  if (o.official && info.commit !== o.startCommit) throw new Error('the commit changed during the official session');
  const dockerUp = await waitForDocker();
  const gate = dockerUp ? await upload.waitForFreeMemory({ readFree: os.freemem, now: Date.now, sleep }) : { ok: false, freeGB: +(os.freemem() / GB).toFixed(2), waitedSeconds: 300, message: 'Docker did not answer within 5 minutes; start Docker Desktop first' };
  const freeBefore = os.freemem();
  const meta = { ...info, mode, run: entry.run, date: started.toISOString(), official: o.official, label, params: { vus: o.vus, warmup: o.warmup, duration: o.duration, pace: o.pace }, k6Image: plan.K6_IMAGE, freeMemoryBeforeGB: +(freeBefore / GB).toFixed(2), memoryGate: { minGB: +(upload.MIN_FREE_BYTES / GB).toFixed(2), freeGB: gate.freeGB, waitedSeconds: gate.waitedSeconds, dockerUp }, host: { cpus: os.cpus().length, totalMemoryGB: +(os.totalmem() / GB).toFixed(2), os: `${os.type()} ${os.release()}` } };
  if (o.redo !== undefined) meta.redo = o.redo; // M7-F: replaces a run that did not count; the failed file is kept in gagal/
  const result = { meta, status: 'ok' };
  const stem = `vu${String(o.vus)}-${o.pace}-run-${String(entry.run).padStart(2, '0')}-${mode}`;
  const taken = fs.existsSync(path.join(outRoot, `${stem}.json`));
  const file = path.join(outRoot, taken ? `${stem}-${started.toISOString().replace(/[-:.]/g, '')}.json` : `${stem}.json`);
  if (!gate.ok) {
    // M7-E: refuse to start (nothing was brought up, so nothing is torn down); the figure is in the file.
    result.status = 'refused-low-memory';
    result.error = gate.message;
    fs.writeFileSync(file, `${JSON.stringify(result, null, 2)}
`);
    process.stdout.write(`run ${entry.run} ${mode}: refused. ${gate.message}
`);
    return result.status;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'privpay-k6-'));
  let listener;
  const files = o.remote ? [...FILES, '-f', LAN_FILE] : FILES;
  try {
    process.stdout.write(`run ${entry.run} ${mode}: fresh stack\n`);
    // Both modes publish the same loopback ports: a stack left over from the other mode would make this one fail to start.
    process.stdout.write(`run ${entry.run} ${mode}: removing the ${mode === 'baseline' ? 'proposed' : 'baseline'} stack if it is running
`);
    compose(mode === 'baseline' ? 'proposed' : 'baseline', ['down', '-v', '--remove-orphans'], 'ignore');
    compose(mode, ['down', '-v', '--remove-orphans'], 'inherit', files);
    let up = compose(mode, ['up', '-d', '--wait'], 'inherit', files);
    if (up.status !== 0) {
      // Docker frees a published loopback port a moment after `down`; one retry on a clean slate, then give up (seen in M7-A).
      compose(mode, ['down', '-v', '--remove-orphans'], 'ignore', files);
      await sleep(15000);
      meta.upRetried = true;
      up = compose(mode, ['up', '-d', '--wait'], 'inherit', files);
    }
    if (up.status !== 0) throw new Error('the stack did not come up');
    meta.imageVersions = imageVersions(mode);
    meta.prometheusTargetsBefore = prometheusTargets(mode);
    // The canary indices of this run: distinct per run, below the 100000 of the canary builder.
    const runBase = Math.floor(Date.now() / 1000) % (99000 - o.vus);
    const k6Options = { containerName: `privpay-k6-run-${mode}`, caFile: caFile(), passwordFile: path.join(secretsDir(), 'keycloak_password_customer'), scriptDir: path.join(root, 'tests', 'performance'), outDir: tmp, mode, vus: o.vus, warmup: o.warmup, duration: o.duration, pace: o.pace, runBase };
    let lowest = freeBefore;
    // One memory sample for both ways of waiting: remembers the lowest value and says whether the abort line is crossed.
    const lowMemory = () => {
      const free = os.freemem();
      lowest = Math.min(lowest, free);
      return free < ABORT_BELOW;
    };
    const summaryFile = path.join(tmp, 'k6-summary.json');
    let code = 0; // local k6 only: the remote k6 exit code is never seen (recorded as null)
    let uploaded; // the listener result once it ends (received, timeout, closed)
    if (o.remote) {
      // The second laptop runs k6 and uploads its summary; this one waits for the file (upload or a manual copy) and reads CPU and memory.
      const lanIp = process.env['PRIVPAY_LAN_IP'] ?? '';
      const lan = plan.lanTarget(lanIp, Number(process.env['KONG_LAN_PORT'] ?? 4443), Number(process.env['IDP_LAN_PORT'] ?? 8080));
      meta.remoteK6 = true;
      const up = o.upload;
      // The listener is open BEFORE the command is printed. Bound to the one LAN address; one PUT from B's address with the token.
      listener = await upload.startUploadListener({ host: lanIp, port: up.port, peerIp: up.peerIp, expectedMode: mode, outFile: summaryFile, timeoutMs: up.timeoutMs });
      listener.done.then((r) => {
        uploaded = r;
        if (r.status === 'timeout') process.stdout.write('upload listener closed after its timeout; copy k6-summary.json by hand to the folder above\n');
      });
      const command = upload.remoteCommand({ k6Args: plan.k6DockerArgs({ ...k6Options, ...lan, ...upload.bPaths(up.bDir) }), bDir: up.bDir, ip: lanIp, port: listener.port, token: listener.token });
      process.stdout.write(`run ${entry.run} ${mode}: on the second laptop, in PowerShell, run this ONE command (k6, then the upload):
${command}
listening on ${lanIp}:${String(listener.port)} for ONE upload from ${up.peerIp}; closes after ${String(Math.round(up.timeoutMs / 60000))} min or the upload.
fallback: copy out\\k6-summary.json by hand to ${tmp}
`);
      const limit = Date.now() + (plan.seconds(o.warmup) + plan.seconds(o.duration) + 1800) * 1000;
      while (!fs.existsSync(summaryFile) && result.status === 'ok') {
        if (Date.now() > limit) { result.status = 'remote-k6-timeout'; break; }
        if (lowMemory()) {
          result.status = 'aborted-low-memory';
          process.stdout.write('free memory is below the abort line: STOP k6 on the second laptop now (Ctrl+C)\n');
        }
        await sleep(5000);
      }
      // A manual copy in progress can leave a half file: wait until it parses (a few tries). An upload is written whole (rename).
      for (let tries = 0; tries < 12 && fs.existsSync(summaryFile); tries += 1) {
        try { JSON.parse(fs.readFileSync(summaryFile, 'utf8')); break; } catch { await sleep(5000); }
      }
      meta.summaryVia = uploaded?.status === 'received' ? 'upload' : 'manual';
      meta.summaryArrivedAt = uploaded?.receivedAt ?? new Date().toISOString();
      result.resourcesNote = 'remote k6: CPU and memory are evaluated at k6.endedAt (the clock of the second laptop); see summaryLagSeconds and resourcesWindowReliable';
    } else {
      const k6 = spawn('docker', plan.k6DockerArgs({ ...k6Options, network: `privpay-${mode}_edge` }), { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      k6.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
      const watch = setInterval(() => {
        if (lowMemory()) { result.status = 'aborted-low-memory'; run('docker', ['kill', `privpay-k6-run-${mode}`]); }
      }, 5000);
      code = await new Promise((resolve, reject) => {
        k6.on('error', reject);
        k6.on('close', resolve);
      }).finally(() => clearInterval(watch));
      if (result.status === 'ok' && code !== 0) { result.status = 'k6-failed'; result.k6Stderr = stderr.replace(/\s+/g, ' ').slice(-600); }
    }
    meta.freeMemoryLowestGB = +(lowest / GB).toFixed(2);
    meta.k6ExitCode = o.remote ? null : code;
    if (fs.existsSync(summaryFile)) result.k6 = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
    // M7-F: k6 writes a summary of zeros when setup() fails; that is not a result (run 16 of 2026-11-13 was recorded `ok` this way).
    if (result.status === 'ok' && !plan.k6HasTraffic(result.k6)) { result.status = 'k6-no-traffic'; result.error = 'the k6 summary has no measured requests (setup failed?)'; }
    // Remote only (M7-E): how long after k6 ended (k6's clock, laptop B) the summary arrived here (this clock). The window is read AT endedAt, not
    // when the file came; the lag also holds the clock difference of the two laptops, so beyond 30 s either way the window is flagged unreliable.
    let evalAt; // unix seconds; undefined = now (k6 ran here and has just ended)
    if (o.remote) {
      const ended = Date.parse(result.k6?.endedAt ?? '');
      if (Number.isFinite(ended)) {
        meta.summaryLagSeconds = Math.round((Date.parse(meta.summaryArrivedAt) - ended) / 1000);
        evalAt = Math.min(ended, Date.now()) / 1000;
        // The upload leaves B right after k6 exits, so for an upload the lag is also a rough (upper bound) estimate of clock(A) - clock(B).
        if (meta.summaryVia === 'upload') meta.clockOffsetEstimateSeconds = meta.summaryLagSeconds;
      }
      result.resourcesWindowReliable = plan.resourceWindow(meta.summaryLagSeconds).reliable;
    }
    const window = plan.seconds(o.duration);
    const q = plan.resourceQueries(window);
    result.resources = { windowSeconds: window, evaluatedAt: new Date(evalAt === undefined ? Date.now() : evalAt * 1000).toISOString(), note: 'cAdvisor through Prometheus; window = the measured phase, evaluated when k6 ended (the warm-up before it is outside the window)', cpuCoresMean: promQuery(mode, q.cpuCoresMean, plan.SERVICE_LABEL, evalAt), memoryBytesPeak: promQuery(mode, q.memoryBytesPeak, plan.SERVICE_LABEL, evalAt), memoryBytesMean: promQuery(mode, q.memoryBytesMean, plan.SERVICE_LABEL, evalAt) };
    // M7-D: 5xx answers per service since the stack started (a fresh stack per run). Timeouts and retries are not metered by the services.
    result.errors5xxByInstance = promQuery(mode, plan.errorQueries().http5xxByInstance, 'instance'); // keyed host:port; {} = no 5xx series, so also read prometheusTargetsAfter
    meta.prometheusTargetsAfter = prometheusTargets(mode);
  } catch (error) {
    result.status = 'error';
    result.error = String(error instanceof Error ? error.message : error).slice(0, 400);
  } finally {
    // M7-F: a run that did not count keeps the tail of the logs of the services in the path (tokens removed), BEFORE `down -v` removes them.
    if (result.status !== 'ok' && result.status !== 'refused-low-memory') {
      try {
        const logs = run('docker', composeArgs(mode, [...files, 'logs', '--no-color', '--tail', '150', 'gateway', 'privacy-service', 'kong', 'keycloak', 'notification-service']), { encoding: 'utf8', env: { ...composeEnvFor(mode), ...(files.includes(LAN_FILE) ? lanEnv() : {}) }, maxBuffer: 16 * 1024 * 1024 });
        const logFile = file.replace(/.json$/, '-failure-logs.txt');
        fs.writeFileSync(logFile, plan.redactLogs(`${logs.stdout ?? ''}${logs.stderr ?? ''}`));
        result.failureLogs = path.relative(root, logFile);
      } catch { /* the logs are a help, not part of the result */ }
    }
    if (listener !== undefined) await listener.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    if (!o.keep) compose(mode, ['down', '-v', '--remove-orphans'], 'ignore', files);
  }
  fs.writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
  process.stdout.write(`run ${entry.run} ${mode}: ${result.status}; lowest free memory ${meta.freeMemoryLowestGB ?? '?'} GB; ${path.relative(root, file)}\n`);
  return result.status;
}

async function main() {
  const o = parse(process.argv.slice(2));
  if (o.official && !plan.isOfficialShape(o)) throw new RangeError('--official needs the Metodologi parameters');
  if (o.remote) plan.assertLanIp(process.env['PRIVPAY_LAN_IP'] ?? '');
  const label = o.official ? 'resmi' : 'kesiapan';
  const start = commitInfo();
  if (o.official && !start.treeClean) throw new Error('an official run needs a clean tree');
  o.startCommit = start.commit;
  const outRoot = path.join(root, 'docs', 'hasil', 'kinerja', label);
  fs.mkdirSync(outRoot, { recursive: true });
  const redo = o.redo === undefined ? undefined : plan.redoEntry(o.redo);
  const order = o.only === undefined ? plan.alternation(o.repeats, o.first) : Array.from({ length: o.repeats }, (_, i) => ({ run: i + 1, mode: o.only }));
  if (order.some((e) => e.mode !== 'baseline' && e.mode !== 'proposed')) throw new RangeError('mode must be baseline or proposed');
  // An official session runs each pace as its own alternating set; the pace never changes inside a set.
  for (const pace of redo === undefined ? plan.pacesFor(o.official, o.pace) : [redo.pace]) {
    const set = { ...o, pace };
    for (const entry of redo === undefined ? order : [{ run: redo.run, mode: redo.mode }]) {
      if ((await oneRun(entry, set, label, outRoot)) !== 'ok') {
        if (o.official) process.stderr.write(`the official session is INCOMPLETE: stopped in the ${pace} set
`);
        return 1;
      }
    }
  }
  return 0;
}

main().then((code) => { process.exitCode = code; }, (error) => { process.stderr.write(`${error instanceof Error ? error.message : 'error'}\n`); process.exitCode = 2; });
