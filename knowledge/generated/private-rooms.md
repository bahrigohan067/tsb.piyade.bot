---
title: Günlük Özel Oda Sistemi
tags: ozel oda, private room, lobi, bekleme, oda kur, odaya katil, 03:00, silme, yetkili, create room, join room
lang: tr,en
audience: public
updated: 2026-12-08
---
## Özel Oda Nasıl Kurulur ve Nasıl Katılınır? (TR)
- **Lobiye Giriş:** **"🔒 ÖZEL ODA Oluşturma/Bekleme"** ses kanalına girdiğinde bot komut kanalına seni etiketleyen butonlu bir mesaj gönderir.
- **🛠️ Oda Kur (Yalnızca Yetkililer):** Yalnızca **Yetkili** rolüne sahip kişiler günde kişi başı en çok 1 (sunucu genelinde en çok 15) özel oda açabilir. Oda adı 2–40 karakter olur ve `🔒` simgesiyle açılır. Oda sahibine kanal yönetimi izinleri verilir; herkes odayı görür ama yalnızca oda sahibinin onayladıkları girebilir.
- **🚪 Odaya Katıl (Herkes — Yetkililer Dahil):** Açık özel odalardan birini menüden seçtiğinde oda sahibine komut kanalında **[✅ Onayla]** / **[❌ Reddet]** isteği gider. Onaylanırsan o gün boyunca odaya girip çıkabilir ve lobideysen otomatik taşınırsın. **Bir Yetkili de başka bir Yetkilinin odasına istek göndermeden giremez.**
- **Günlük 03:00 Temizliği:** Özel odalar boşalsa bile silinmez. Her gece **02:50**'de oda sohbetine uyarı gider, **03:00**'te (Türkiye saati) içerdekiler lobiye taşınır ve tüm özel odalar otomatik silinir. Oda sahibi sunucudan ayrılırsa oda hemen silinir.

## Daily Private Voice Rooms (EN)
- Join the **"🔒 ÖZEL ODA Oluşturma/Bekleme"** voice lobby to receive buttons in the command channel.
- **Create Room (Staff only):** Staff can create a locked `🔒` voice room (2–40 chars, max 1 per owner, 15 server-wide). Everyone can see it, but only approved users can join.
- **Join Room (Everyone, including Staff):** Pick an open room to send an Approve/Reject request to the owner (even Staff must request access to another Staff member's room). Approved members get full-day access and are moved from the lobby.
- **Daily 03:00 Cleanup:** Rooms stay open even when empty; a warning is posted inside the room chat at 02:50, and all rooms are deleted at **03:00** (Europe/Istanbul) after moving members back to the lobby.
