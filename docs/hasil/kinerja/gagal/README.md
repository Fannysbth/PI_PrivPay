# Run resmi yang tidak dihitung

`vu100-realistic-run-06-proposed.json` (2026-11-13, commit 6ddbd51): `setup()` k6 gagal dengan "registration 0 answered 401" saat membuat pengguna uji, jadi tidak ada trafik terukur (`http_reqs` = 0). Runner saat itu menandainya `ok` karena tidak memeriksa isi ringkasan. Berkas tidak dihapus dan tidak dipakai dalam analisis; penggantinya dijalankan ulang dengan `pnpm perf:run --official --redo realistic:6 ...` (M7-F) dan membawa `meta.redo`. Sebab 401 belum terbukti (log tumpukan hilang); bila terulang, runner kini menyimpan log berkas `*-failure-logs.txt`.
