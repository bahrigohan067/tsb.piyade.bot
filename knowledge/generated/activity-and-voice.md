---
title: Oyun Etkinliği, Aktiflik Rolleri, Ses Aktarma ve Süre Sayımı
tags: aktivite, aktivitem, oyun, aktiflik rolu, ses aktarma, geri sayim, salon 1, mobil, ses suresi, aylik sifirlama, ayarlarim, activity, voice transfer, lounge 1, mobile, voice time, monthly reset
lang: tr,en
audience: public
updated: 2026-12-04
---
## Oyun Aktiflik Rolleri ve Otomatik Ses Aktarma (TR)
- **Oyun Aktiflik Rolleri:** 🧱 **Roblox Oyun Aktiflik** (Roblox), 🪖 **Zula Oyun Aktiflik** (Zula), ⛏️ **Minecraft Oyun Aktiflik** (Minecraft), 🎯 **CS2 Oyun Aktiflik** (CS2).
- **Ses Şartlı Rol Verme:** Bir oyun Discord etkinliğinde kesintisiz **15 saniye** göründüğünde ve üye **bir ses kanalındayken** ilgili Oyun Aktiflik Rolü otomatik verilir. Ses dışındayken oyun açılırsa rol verilmez; sonradan herhangi bir ses kanalına girince rol otomatik tanımlanır.
- **Otomatik Ses Aktarma ve Geri Sayım:** Üye ses kanalındayken desteklenen bir oyundaysa (AFK, Sahne, Özel Oda lobisi ve özel odalar hariç), komut kanalında **10 saniyelik** iptal edilebilir geri sayım başlar ve üye ilgili oyunun ses kanalına taşınır. İptal edilirse o oturum boyunca tekrar taşınmaz.
- **Sesten Düşünce Yeniden Aktarma:** Oyun kanalındayken bağlantı kopması veya düşme sonrası tekrar bir ses kanalına girersen ve oyun sürüyorsa bot yeniden geri sayımla oyunun kanalına aktarır (oturum başına en çok 3 kez, aralarında 30 sn).
- **Oyun Bitişi ve Salon 1'e Dönüş:** Oyunu kapattıktan **5 saniye** sonra aktiflik rolü alınır ve üye bir oyun ses kanalındaysa sessizce **Salon 1** ses kanalına geri aktarılır.

## Mobil Oyuncular İçin /oyun Komutu ve Gece 00:00 Temizliği (TR)
- Telefon veya tabletten oynanan oyunları Discord otomatik algılayamadığı için mobil oyuncular `/oyun` (İngilizce: `/game`) komutunu kullanıp tek satırdaki 4 butondan (**Roblox**, **Zula**, **Minecraft**, **CS2**) oynadıkları oyunun aktiflik rolünü manuel alabilir veya tekrar basarak bırakabilir.
- `/oyun` ile alınan roller **ses kanalına aktarma yapmaz** ve aylık oyun süresine eklenmez. Bu manuel roller her gece **00:00'da** (Türkiye saati, Europe/Istanbul) otomatik alınır.

## Aylık Oyun ve Ses Süresi, /aktivitem ve Ayarlarım (TR)
- Bot, her ay oynanan oyunların toplam süresini (tüm Roblox oyunları tek **Roblox** satırında toplanır) ve sunucudaki ses kanallarında geçirilen toplam süreyi (**🔊 Ses Kanallarında**) sayar. AFK kanalı ve Özel Oda bekleme lobisi ses süresine sayılmaz; özel odalar ve sahne kanalları sayılır.
- `/aktivitem` komutu bu ayki oyun ve ses sürelerini gösterir. Kartın altındaki **⚙️ Ayarlarım** butonundan **Etkinlik Takibi**, **Otomatik Ses Aktarma** veya **Oyun Bitince Salon 1'e Dön** özelliklerini kapatıp açabilir; **🧪 Neden aktarılmadım?** ve **🔍 Botun Gördüğü Etkinlik** araçlarıyla teşhis yapabilirsin.
- Her ayın 1'inde **00:00'da** (Türkiye saati) aylık oyun ve ses süreleri sıfırlanır.

## Game Activity, Voice Transfer, Lounge 1, /game & Monthly Time (EN)
- **Activity Roles:** 🧱 **Roblox Game Activity** (Roblox), 🪖 **Zula Game Activity** (Zula), ⛏️ **Minecraft Game Activity** (Minecraft), 🎯 **CS2 Game Activity** (CS2). Roles are granted automatically after 15s of playing while in a voice channel, and removed 5s after stopping (returning you silently to **Lounge 1** from managed game voice channels).
- **Auto Voice Transfer:** Starts a cancellable 10s countdown to move you to the game's voice channel (AFK, Stage, and Private Rooms are excluded). Disconnects can re-arm transfer up to 3 times per session.
- **Mobile `/game` (`/oyun`):** Gives/removes the 4 activity roles manually without voice transfer or playtime counting; cleared automatically every day at **00:00** (Europe/Istanbul).
- **`/activity` (`/aktivitem`):** Shows monthly playtime (Roblox family grouped) and monthly voice channel time (lobby & AFK excluded, private rooms counted), reset on the 1st of every month. Use **⚙️ My Settings** to opt out of tracking, auto-move, or Lounge 1 return.
