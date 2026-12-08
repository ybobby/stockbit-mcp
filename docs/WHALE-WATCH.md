# Whale watch: alert transaksi besar ke Telegram

`stockbit-live watch` menjalankan detektor live sepanjang jam bursa dan mengirim setiap alert ke
Telegram. Perintah ini tidak menambah detektor baru dan tidak mengubah ambang batas. Ia hanya
menjalankan `stockbit-live signals` terus-menerus, lalu mengirim hasil yang lolos filter alert ke
chat Anda.

Perintah ini **tidak bisa** membuat, mengubah, atau membatalkan order. Isinya hanya pengukuran,
bukan sinyal beli atau jual.

## Apa yang dideteksi

| Sinyal | Artinya |
| --- | --- |
| 🐋 `value-surge` | Uang masuk dalam potongan besar: rata-rata nilai per transaksi di window ini jauh di atas rata-rata sesi saham itu (default ≥5x), **dan** nilai di window ini jauh di atas laju normalnya (≥3x), minimal Rp300 juta. |
| 📚 `book-imbalance` | Top 5 level order book berat sebelah (≥75% bid atau ≤25%) selama tiga pengecekan saham itu berturut-turut (untuk saham di rotasi sekitar 10 menit). |
| 🧱 `wall-change` | Antrian besar di bid atau offer hilang lebih cepat daripada yang bisa dijelaskan oleh transaksi, atau wall baru muncul. |
| 📏 `band-approach` | Harga sudah menempuh minimal dua pertiga jalan dari penutupan kemarin ke batas ARA/ARB, **dan** sisa antrian menuju batas tinggal sedikit dibanding laju transaksi terakhir. |
| ⚠️ `uma-flag`, ⛔ `floor-locked` | Saham diberi UMA, atau terkunci di ARB dengan bid kosong. |
| 🐋 `whale` | **Dikonfirmasi di running trade:** ada transaksi tunggal yang besar untuk ukuran saham itu, atau sapuan satu arah, lengkap dengan sisi agresor (HAKA/HAKI). Lihat bagian "Konfirmasi whale". |

Sinyal 📈 📚 🧱 📏 🌅 adalah **anomali**. Sejak 29 Nov anomali **tidak dikirim** ke grup: tetap
dideteksi, dicatat di log (`delivered: "log-only"`), dan tetap memicu konfirmasi whale. Pada 27 Nov
anomali menyumbang 156 dari 446 pesan. `--send-anomalies` mengirimnya lagi, dengan awalan "Anomali ·". Kalau anomali di satu saham
lolos konfirmasi, yang dikirim cukup satu pesan 🐋 yang menyebut anomali itu sebagai pemicunya.

Telegram tidak bisa mewarnai teks, jadi warna dipasang lewat tanda di depan kata yang ditebalkan. Baris
"Level:" memakai ⬜ **Info**, 🟨 **Pantau**, 🟧 **Penting**, 🟥 **Sangat penting**, serta 🟢 **HAKA** dan
🔴 **HAKI**. Pesan tidak memuat jam sendiri karena Telegram sudah mencatat waktu tiap pesan. Jam
transaksi di isi pesan ditulis JJ:MM:DD. Pesan dikirim sebagai HTML Telegram. Kalau Telegram menolak markup-nya, pesan yang sama
dikirim ulang sebagai teks polos.

Yang **tidak bisa** dilakukan: menyebut siapa pembelinya. IDX menutup kode broker di running trade
sejak 6 Desember 2021. Blok "Broker context" di bawah alert adalah ringkasan broker **sesi
sebelumnya** (akhir hari), dan diberi label dengan tanggalnya. Itu konteks, bukan pengamatan live.

Jumlah alert ke Telegram **tidak dibatasi**. Yang menyaring adalah detektornya sendiri, ditambah
tiga pengaman: cooldown 15 menit untuk sinyal yang sama di saham yang sama (kecuali sinyal baru 2x
lebih kuat), 15 menit pertama dan menjelang penutupan hanya meloloskan sinyal `critical`, dan kalau
>40% saham memicu sinyal yang sama, yang dikirim cukup satu pesan "market-wide". Sinyal ⛔ `floor-locked` (terkunci
di ARB) hanya dikirim sekali per saham per hari, karena kondisi itu biasanya bertahan sampai tutup. Alert `wall-change`
hanya dikirim kalau antrean yang muncul atau ditarik bernilai minimal Rp1 miliar (`wallMinValue` di
`src/live/signals.ts`). (Perintah `stockbit-live signals` tetap memakai batas lama 5 per interval
dan 25 per sesi.)

## 1. Siapkan bot Telegram

1. Di Telegram, chat **@BotFather**, kirim `/newbot`, ikuti langkahnya, lalu simpan token yang
   diberikan.
2. Kirim pesan apa saja ke bot baru Anda (misalnya `halo`).
3. Buka `https://api.telegram.org/bot<TOKEN>/getUpdates` di browser. Cari `"chat":{"id":123456789`.
   Angka itu adalah chat id Anda. Untuk grup, id-nya negatif.

Token hanya boleh disimpan di environment variable, jangan pernah sebagai flag di command line.

## 2. Uji di laptop

Login sekali (membuka browser):

```bash
npm ci
npm run build
node dist/bin/stockbit-auth.js login
node dist/bin/stockbit-auth.js status
```

Coba dulu tanpa mengirim apa pun ke Telegram. Alert akan dicetak di terminal:

```bash
node dist/bin/stockbit-live.js watch all 1m --dry-run
```

Kalau sudah yakin, set token lalu jalankan.

macOS / Linux:

```bash
export STOCKBIT_TELEGRAM_BOT_TOKEN="123456:ABC..."
export STOCKBIT_TELEGRAM_CHAT_ID="123456789"
node dist/bin/stockbit-live.js watch all 1m
```

Windows PowerShell:

```powershell
$env:STOCKBIT_TELEGRAM_BOT_TOKEN = "123456:ABC..."
$env:STOCKBIT_TELEGRAM_CHAT_ID = "123456789"
node dist/bin/stockbit-live.js watch all 1m
```

Biarkan berjalan. Di luar jam pantau (08:45 sampai sebelum 16:00 WIB, Senin sampai Jumat) watcher hanya
menunggu, lalu otomatis mulai lagi besok pagi dengan baseline dan kuota alert yang baru. Tekan
Ctrl-C untuk berhenti. Catatan: jam bursa ini tidak tahu hari libur IDX.

### Pilihan cakupan dan interval

| Contoh | Artinya |
| --- | --- |
| `watch all 1m` | 100 saham paling aktif, dicek tiap 1 menit. Satu request mencakup semuanya. |
| `watch watchlist 1m` | Watchlist default Anda. |
| `watch watchlist:Bandar 30s` | Watchlist bernama "Bandar", tiap 30 detik. |
| `watch BBCA,BMRI,ANTM 1m` | Saham tertentu saja. |
| `watch all 1m transaksi besar minimal 1 miliar` | Kalimat bebas di akhir mempersempit sinyal (di sini: hanya value-surge, window di bawah Rp1 miliar diabaikan). Saat start, watcher mencetak bagaimana kalimat itu ditafsirkan. Lihat `src/live/promptspec.ts`. |

Interval tercepat 20 detik. Order book dibaca maksimal untuk 12 saham per pass, supaya akun Anda
tidak membanjiri API yang tidak resmi ini. Dua belas itu dibagi begini (dengan interval 1 menit):

- Tiap 5 menit, `top-stock` dibaca sekali dan 48 saham teraktif disusun menjadi antrean.
- **3 slot tetap** dibaca setiap menit: saham yang baru memicu alert (selama 15 menit), lalu saham
  teratas di antrean.
- **9 slot bergilir** berjalan menyusuri sisa antrean. Dalam 5 menit, 9 x 5 = 45 saham terbaca.
- Total 3 + 45 = 48 saham per 5 menit, tetap 12 request order book per menit.

Konsekuensinya, saham di slot bergilir dihitung dengan jendela sekitar 5 menit, jadi alertnya bisa
terlambat sampai 5 menit dan lonjakan nilainya dirata-rata selama 5 menit. Saham di slot tetap tetap
memakai jendela 1 menit. Baris `pass` di log mencatat `booksRead` dan `ranked: true` pada pass yang
menyusun ulang antrean.

### Konfirmasi whale

Aktif bawaan di `watch` (matikan dengan `--no-whale`). Setiap menit:

1. **Saham yang memicu anomali** (maksimal 5, yang paling kuat) dicek running trade-nya: transaksi
   terbaru dengan `sort=desc`, disaring server dengan `minimum_lot`, mundur sampai awal jendela
   anomali.
2. **Seluruh pasar disapu**: satu sampai empat request running trade tanpa kode saham, minimal 1.000 lot,
   melanjutkan dari nomor transaksi terakhir yang sudah dibaca. Ini menangkap transaksi besar di
   saham yang tidak ada di antrean 48.
3. **Saham yang lolos mendapat slot pantau** (maksimal 5): dicek tiap menit, pesan lanjutan dikirim
   hanya kalau ada transaksi besar baru. Slot ditutup setelah 10 menit sepi atau 30 menit sejak dibuka.
   Sapuan dan slot mengabaikan transaksi yang lebih tua dari 3 menit, supaya watcher yang dinyalakan
   saat istirahat siang tidak mengirim transaksi sebelum istirahat sebagai whale (terjadi 27 Nov).

Ambangnya **per saham**, karena Rp100 juta di saham kecil bisa sudah besar sementara Rp1 miliar di
BBCA belum. Satu transaksi disebut whale kalau melewati dua ukuran sekaligus:

- minimal **sekian persen dari rata-rata nilai transaksi harian 20 hari terakhir (ADV20)** saham itu,
  menurut tier di bawah, dengan batas atas Rp37,5 miliar (tanpa data harian: Rp600 juta);
- minimal **10x rata-rata nilai per transaksi saham itu hari ini**.

| ADV20 | Ambang | Paling kecil |
| --- | --- | --- |
| di atas Rp250 M | 0,75% × ADV20 | Rp3,75 M |
| Rp100 sampai 250 M | 1,5% × ADV20 | Rp3 M |
| Rp5 sampai 100 M | 3% × ADV20 | Rp600 juta |
| di bawah Rp5 M | 15% × ADV20 | Rp300 juta |

Batas paling kecil tiap tier sama dengan puncak tier di bawahnya. Dengan begitu saham yang sedikit
lebih ramai tidak pernah mendapat ambang yang lebih ringan di batas Rp100 M dan Rp250 M. Di batas
Rp5 M ambangnya memang turun sedikit (dari sekitar Rp750 juta ke Rp600 juta), sesuai pilihan owner.
Sejak 29 Nov semua share dan batas tier digandakan (owner). Hari penuh pertama, 27 Nov, masih
mengirim 201 whale di 113 saham; diputar ulang dengan ambang 2x tinggal 65 whale di 49 saham.
Sejak 30 Nov semuanya dinaikkan lagi 1,5x (owner), termasuk batas atas dan ambang cadangan. Hari itu
masih ada 93 whale di 63 saham dan 121 sinyal 🧽; diputar ulang dari log dengan 1,5x kira-kira tinggal
38 whale di 30 saham dan paling banyak 59 sinyal 🧽 (ambang 🧽 mengikuti ambang whale).

Pesan lanjutan tidak dibatasi jumlahnya. Ambang tier di atas sudah menjadi saringannya.

Sapuan dihitung kalau transaksi satu sisi dalam 30 detik totalnya minimal 2x ambang dan memakan minimal
2 level harga. Arah disebut HAKA/HAKI kalau satu sisi memegang minimal 70% nilai transaksi besar;
kalau tidak, pesannya "transaksi besar dua arah". Transaksi negosiasi dan lelang tidak dihitung.
Pelakunya tidak bisa diketahui: kode broker di running trade ditutup bursa sejak Desember 2021.

Rata-rata nilai harian dibaca sekali per saham per hari (2 request) dan disimpan di
`~/.stockbit/whale-adv.json`. Baris `pass` di log mencatat `whale` (request, jumlah konfirmasi, hasil
sapuan, slot aktif, dan `sweepGap` kalau sapuan pasar kehabisan halaman). Ambang ada di
`WHALE_DEFAULTS` (`src/live/prints.ts`) dan batas request di `CONFIRM_LIMITS` (`src/live/confirm.ts`).

### Antrean terserap transaksi kecil (🧽, uji coba)

Whale melihat sisi agresor. Penjual besar yang memasang limit sell di beberapa harga lalu membiarkan
banyak pembeli kecil memakannya tidak pernah terlihat sebagai whale: setiap transaksinya kecil dan
agresornya pembeli. Detektor ini menangkap pola itu, dan kebalikannya (antrean beli besar yang menyerap
banyak jual kecil).

Untuk saham yang transaksinya di antara dua bacaan order book minimal setara ambang whale-nya, watcher
membaca seluruh running trade di rentang itu (maksimal 3 saham per menit, 2 halaman per saham), lalu
memberi tanda kalau semua ini terpenuhi:

- minimal 30 transaksi di satu sisi, dan sisi itu memegang minimal 70% nilai;
- tidak ada satu transaksi pun yang mencapai ambang whale, dan median transaksinya maksimal 5% ambang;
- nilai yang termakan minimal 1x ambang whale, terkumpul di paling banyak 3 level harga yang memegang
  minimal 80% nilai sisi itu (harga tertahan, tidak lari);
- di salah satu level itu ada antrean awal minimal setengah ambang, atau antrean terisi lagi selama
  dimakan sebesar itu.

Pesannya menyebut nilai yang termakan, jumlah dan median transaksi, isi ulang antrean, dan sejak
30 Nov 2026 (owner):

- 👥 **ukuran transaksi sisi penghantam**: berapa persen transaksi berukuran ritel (di bawah Rp50 jt)
  dan porsi nilainya, serta porsi nilai 10 transaksi terbesar;
- 🏷️ lima transaksi terbesar;
- ✂️ **potongan seragam** kalau ada minimal 5 transaksi berturut-turut dengan lot yang sama (minimal
  10 lot), indikasi satu order besar yang dipecah;
- 🧱 **jumlah order antrean** di setiap level sekarang dan rata-rata lot per order, dibanding bacaan
  awal ("awal tidak terbaca" kalau harga baru masuk ke level itu);
- 🧭 **verdict** berbasis aturan dari level dengan nilai terbesar: *penyerapan beli* / *tembok jual
  aktif* (antrean masih ada dan terisi lagi), *antrean menahan tapi tidak diisi lagi* / *tembok jual
  menipis* (masih ada, tidak diisi), atau *jebol* (antrean habis), ditambah satu kalimat tentang
  ukuran transaksi penghantam.

Yang tetap tidak bisa: jumlah akun dan broker per transaksi. Kode broker di running trade ditutup BEI
sejak Desember 2021, dan satu order agresif yang bertemu banyak antrean tercatat sebagai banyak
transaksi, jadi "151 transaksi" berarti 151 pencocokan, bukan 151 akun. Jumlah order antrean juga
batas atas, karena satu akun bisa memasang beberapa order.

Selama masa kalibrasi sinyal ini **dikirim ke grup dengan tanda uji coba**: judulnya diawali
"Uji coba ·" dan ada baris miring "🧪 Sinyal uji coba: ambangnya belum final dan masih dikalibrasi."
Setiap kirimannya juga tercatat di log (`kind: "absorption"`). `--log-only-absorption` membuatnya
hanya dicatat di log. Ambang ada di `ABSORPTION_DEFAULTS`
(`src/live/absorption.ts`), batas request di `CONFIRM_LIMITS`.

### Posisi terhadap support dan resistance (📍)

Sejak 8 Des 2026 (owner) setiap alert whale 🐋 dan antrean terserap 🧽 mendapat satu baris di bawah
judulnya, misalnya "📍 HAKA di resistance 2.130 (high 20 hari, jarak -0,5%)". Baris ini hanya
menyebut posisi, belum ada verdict. Apa yang biasanya terjadi sesudah tiap posisi diukur dulu di
`whale-alert/analisa/studi_whale.py`; verdict baru ditambahkan kalau hasil studinya bertahan.

- **Level** dari bar harian SEBELUM hari ini: swing high/low 60 sesi (bar yang tegas lebih
  tinggi/rendah dari 3 bar kiri dan kanan), high/low 20 sesi, dan high/low kemarin. Level di atas
  close kemarin = resistance, di bawahnya = support.
- **Pita** "di" sebuah level: 0,25 ATR(14), minimal 2 tick dan maksimal 1,5% dari harga, hanya di sisi
  dekat. Melewati level = *tembus resistance* / *jebol support*. Di luar pita = *di tengah range*.
- **Harga** yang dinilai: transaksi whale terbesar (atau sapuan), dan untuk 🧽 level antrean utama.
- **Biaya**: bar harian dibaca sekali sehari per saham yang memicu alert (sekitar 6 request, 12 baris
  per halaman), disimpan di `~/.stockbit/whale-levels.json`.
- Posisinya ikut dicatat di log (`position`). `--no-levels` mematikan baris ini.

### Rekap sesi 1 dan rekap harian (🧾)

Grup menerima dua rekap (owner, 30 Nov 2026):

- **Rekap sesi 1** saat istirahat siang mulai (12.00, Jumat 11.30), merangkum sesi 1. Hanya dikirim
  oleh watcher yang sempat memantau sebagian sesi 1; watcher yang baru dinyalakan saat istirahat
  tidak mengirimnya.
- **Rekap harian** begitu jendela whale watch tutup pukul 16.00, merangkum sepanjang hari, sesi 1
  ikut terhitung.

Isi keduanya sama:

- jumlah alert whale, jumlah saham, dan jumlah pesan lanjutan;
- berapa saham yang HAKA dominan, HAKI dominan, dan dua arah (sisi dominan minimal 70% nilai);
- 10 saham dengan nilai whale terbesar, masing-masing dengan sisi agresor, jumlah alert dan lanjutan,
  serta label AlfeySaham kalau ada; sisanya diringkas jadi "...dan N saham lain";
- jumlah sinyal antrean terserap 🧽 (uji coba) dan 10 saham yang paling sering memunculkannya;
- catatan kalau hari itu whale watch sempat gagal membaca data pasar.

Rekap dibangun dari log, bukan dari ingatan proses, jadi watcher yang di-restart siang hari tetap
merekap satu hari penuh. Watcher yang baru dinyalakan setelah 16.00 tidak mengirim rekap. Hari tanpa
whale tetap dapat pesan singkat "Tidak ada whale yang terdeteksi hari ini" (atau "di sesi 1"), supaya grup yang sepi
tidak terbaca sebagai watcher yang mati.

Nilai per saham adalah jumlah nilai yang dihitung setiap alert whale dan pesan lanjutannya
(`facts` di log, ada sejak 30 Nov 2026). Dua temuan bisa membaca potongan tape yang tumpang tindih,
jadi angkanya disebut perkiraan di pesan. Alert dari log sebelum 30 Nov tetap dihitung, dengan
keterangan "nilai tidak tercatat". `--no-recap` mematikan kedua rekap. Kode di `src/live/recap.ts`.

### Dari mana angkanya

Sejak 26 Nov 2026, semua detektor menghitung dari **order book** masing-masing saham. Order book
memuat nilai, jumlah transaksi, dan volume kumulatif sejak bursa buka, jadi selisih dua bacaan
berturut-turut adalah transaksi yang terjadi di antaranya. `top-stock` hanya dipakai untuk menyusun
antrean 48 saham teraktif.

Alasannya: pada 26 Nov, saat bursa buka, angka `top-stock` terbukti bukan angka kumulatif. Nilainya
bisa turun antar bacaan dan 27 dari 100 baris punya frekuensi negatif. Menghitung selisih dari angka
itu menghasilkan 13 kali "sesi baru" palsu dalam satu pagi dan alert yang membandingkan dengan volume
transaksi yang keliru.

Akibatnya, saham hanya bisa memicu alert setelah order book-nya dibaca dua kali. Bacaan yang berjarak
lebih dari 7 menit tidak dibandingkan; bacaan baru menjadi titik awal lagi.

### Flag

- `--wide`: selain 100 saham top-stock, pantau juga daftar **top nilai, top volume, dan top
  frekuensi** dari Movers Stockbit (masing-masing maksimal 50 saham, jadi 3 request tambahan per
  penyusunan antrean). Ini untuk saham murah yang transaksinya banyak secara lot tapi kecil secara rupiah, yang
  hampir tidak pernah masuk top-stock. Saham yang hanya datang dari daftar Movers:
  - memakai batas transaksi besar Rp100 juta per window, lebih rendah dari batas biasa Rp300 juta,
  - mendapat 16 dari 48 tempat di antrean, dipilih berdasarkan lot terbanyak (tempat yang tidak
    terpakai kembali ke saham top-stock, jadi jumlah request order book tetap 12 per menit),
  - alert-nya diberi keterangan "Saham ini masuk lewat daftar top ... Stockbit, di luar 100 saham
    utama".
  **Catatan 26 Nov 2026:** selama jam bursa ketiga daftar Movers kembali KOSONG, dan baru terisi
  setelah bursa tutup. Jadi saat ini `--wide` belum menambah saham apa pun di jam bursa (`moversOnly`
  0). Flag tetap ada karena biayanya hanya 3 request murah, dan langsung berguna kalau Stockbit mulai
  mengisi daftar itu di jam bursa. Daftar kosong tidak lagi dicatat sebagai error.

- `--dry-run`: deteksi dan cetak, tanpa mengirim ke Telegram.
- `--no-context`: jangan tambahkan ringkasan broker kemarin di bawah alert.
- `--always`: tetap polling di luar jam bursa. Hanya untuk uji coba, karena pasar yang tutup akan
  terbaca datar.
- `--no-alfey-labels`: matikan label AlfeySaham untuk run ini (lihat di bawah).
- `--send-anomalies`: kirim juga anomali ke grup (default: hanya dicatat di log).
- `--log-only-absorption`: sinyal antrean terserap 🧽 hanya dicatat di log (default: dikirim dengan tanda uji coba).
- `--no-recap`: jangan kirim rekap sesi 1 maupun rekap harian.
- `--no-levels`: jangan tambahkan baris posisi support/resistance 📍.

### Label posisi aktif dan kandidat AlfeySaham

Kalau `whale-watch.env` berisi `ALFEY_WATCHLIST_URL` (`https://alfeysaham.com/api/whale-watchlist`)
dan `ALFEY_WATCHLIST_TOKEN` (sama dengan `WHALE_WATCHLIST_SECRET` di Vercel AlfeySaham), setiap alert
dan pesan lanjutan untuk saham yang sedang jadi posisi aktif atau kandidat Alfey diberi baris tebal di
bawah judul:

- **📌 Posisi Aktif AlfeySaham**
- **📋 Kandidat per 26 Nov 2026** (tanggal setup terbit)

Daftar dibaca saat putaran pertama lalu tiap 15 menit, jadi kandidat yang terpicu entry siang hari
ikut berubah label. Endpoint itu hanya memberi kode saham, status, dan tanggal (keputusan D-093 di
AlfeySaham), tanpa harga entry, SL, atau TP. Kalau gagal dibaca, daftar terakhir tetap dipakai sampai
2 jam, lalu label hilang; kegagalan hanya dicatat di log (`labels-failed`), tidak dikirim ke grup.
Saham di daftar ini juga diprioritaskan masuk antrean 48 order book selama ia muncul di peringkat.
Label ini membuka posisi berjalan Alfey, jadi hanya untuk grup internal. Tanpa kedua env itu, atau
dengan `--no-alfey-labels`, tidak ada label.

### Log

Setiap pass, alert, dan perubahan status ditulis sebagai satu baris JSON di stdout dan di
`~/.stockbit/whale-alerts.log`. Log ditulis **sebelum** Telegram dicoba, jadi kalau Telegram gagal
catatannya tetap ada. Baris dengan `"type":"pass"` berisi berapa sinyal terdeteksi dan berapa yang
dikirim, yang berguna untuk mengkalibrasi ambang batas.

### Kalau ada masalah

- **Sesi Stockbit kedaluwarsa**: watcher mengirim satu pesan ⛔ ke Telegram lalu berhenti dengan exit
  code 3. Login ulang dengan `stockbit-auth login`, lalu jalankan lagi.
- **Gagal membaca pasar 3x berturut-turut** saat jam perdagangan: satu pesan ⚠️ dikirim ("diam bukan
  berarti pasar sepi"), lalu pesan ✅ saat pulih. Kegagalan di luar jam perdagangan (pra-pembukaan
  08:45 sampai 09:00, istirahat siang, sesudah 15:50) tetap dicatat di log dengan `"counted":false`
  tetapi tidak memicu pesan, karena pasar memang kosong di jam itu.

## 3. Pindah ke VPS (nanti)

Spek kecil cukup: 1 vCPU, 1 GB RAM, Ubuntu, lokasi Jakarta, dan **menyala terus** (bukan serverless).

1. Pasang Node.js 22+ dan git, clone repo ini, lalu `npm ci && npm run build`.
2. **Login.** VPS tidak punya layar untuk browser, dan file token dari laptop tidak bisa disalin
   begitu saja karena dienkripsi dengan kunci per mesin. Pakai salah satu:
   - `node dist/bin/stockbit-auth.js import-har login.har --shred`, dengan file `.har` yang Anda
     rekam di browser laptop (langkahnya ada di `stockbit-auth import-har --help`), lalu dikirim ke
     VPS dengan `scp`. `--shred` menghapus file itu setelah diimpor, karena isinya password dan
     cookie dalam bentuk teks biasa.
   - `node dist/bin/stockbit-auth.js bootstrap` untuk menempel refresh token secara manual.
3. Jalankan watcher **hanya di satu tempat**. Refresh token berotasi, jadi laptop dan VPS yang
   memakai login yang sama akan saling mengeluarkan.
4. Agar otomatis jalan lagi setelah reboot atau crash, buat `/etc/systemd/system/whale-watch.service`:

```ini
[Unit]
Description=Stockbit whale watch
After=network-online.target

[Service]
User=stockbit
WorkingDirectory=/home/stockbit/stockbit-mcp
Environment=STOCKBIT_FORCE_FILE_STORE=1
EnvironmentFile=/home/stockbit/whale-watch.env
ExecStart=/usr/bin/node dist/bin/stockbit-live.js watch all 1m
Restart=on-failure
RestartSec=60
# Exit 3 = sesi Stockbit kedaluwarsa. Restart tidak akan membantu, jadi jangan ulangi.
RestartPreventExitStatus=3

[Install]
WantedBy=multi-user.target
```

`/home/stockbit/whale-watch.env` berisi dua baris `STOCKBIT_TELEGRAM_BOT_TOKEN=...` dan
`STOCKBIT_TELEGRAM_CHAT_ID=...`, dengan `chmod 600`. Lalu jalankan:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now whale-watch
journalctl -u whale-watch -f
```

Kalau sesi kedaluwarsa, watcher mengirim satu pesan 🛠️ "mode maintenance" ke grup (tanpa menyebut
login atau sumber data; instruksi login ulang hanya tampil di Terminal) lalu berhenti dengan exit 3, dan systemd tidak
mengulanginya (supaya Telegram tidak dibanjiri pesan yang sama). Setelah login ulang, jalankan
`sudo systemctl restart whale-watch`. Putaran sukses pertama sesudahnya mengirim "✅ Whale watch aktif
kembali" sekali (penandanya file `~/.stockbit/whale-maintenance`). Crash lain tetap di-restart otomatis.
