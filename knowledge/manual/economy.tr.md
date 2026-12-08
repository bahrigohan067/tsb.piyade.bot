---
title: Pi_COİN Sanal Ekonomisi, Kurgusal Borsa ve Şans Oyunları Rehberi
tags: pi_coin, pi, ekonomi, cuzdan, gunluk, transfer, bildirim, borsa, hisse, varlik, temettu, emir, devre kesici, sans, yazitura, slot, blackjack, roket, mayin, cark, dilim, piyango, bilet numarasi, duello, kazikazan, kazi kazan, rtp, dogrula, sorumlu oyun, mola, limit, kar zarar, yatirim tavsiyesi, site borsa
lang: tr
audience: public
updated: 2026-12-08
---

## Pi_COİN Nedir? (Kapalı Devre Sanal Oyun Parası)
- **Pi_COİN** (kısa adı `Pi`, simgesi `🪙`), yalnızca Piyade topluluğunun eğlence amaçlı **sanal oyun parasıdır**.
- **Gerçek değeri yoktur**, gerçek kripto para değildir ve **"Pi Network" kripto parasıyla hiçbir ilişkisi yoktur**.
- Gerçek paraya, Robux'a, oyun hesabına veya dış herhangi bir değere çevrilmez; satın alma, bozdurma veya para çekme özelliği **kesinlikle yoktur**.
- Tüm bakiyeler tam sayıdır (küsurlu kuruş yoktur; ücret ve ödemeler aşağı yuvarlanır). Her bakiye değişimi değişmez çift taraflı deftere işlenir.
- Hesaplar ilk kullanımda otomatik açılır ve başlangıç bakiyesi **5.000 Pi**'dir. Yalnızca kayıtlı (ve Askıda/Yasaklı olmayan) üyeler işlem yapabilir.

## Cüzdan, Günlük Ödül, Yardım Paketi, Transfer ve Bildirimler (/pi)
- **`/pi bakiye`**: Cüzdan bakiyeni, borsa portföy değerini, net servetini, kâr/zarar özetini (Bugün / 7 Gün / Toplam — **başlangıç 5.000 Pi bakiyesi ve transferler kâr/zarara dahil edilmez**; "bugün" `Europe/Istanbul` 00:00'dan itibaren oyunlar + borsa gerçekleşen/gerçekleşmemiş değişimi + ödüller − ücretler/vergiler olarak hesaplanır), günlük serini ve limit/mola durumunu gösterir (her yerde yalnız sana görünür / ephemeral).
- **`/pi gunluk`**: Her gün (`Europe/Istanbul` 00:00 sıfırlama) **1.000 Pi** taban ödül + seri bonusu (gün başı `+100 Pi`, en çok `+1.000 Pi`; toplamda 2.000 Pi'ye kadar, 36 saat seri toleransı) verir. Yalnızca Bot Komut kanalında (<#1559316204030533722>) çalışır.
- **`/pi yardim`**: Net servetin **200 Pi'nin altındaysa** 24 saatte bir **500 Pi** yardım paketi alabilirsin.
- **`/pi gonder <kisi> <miktar>`**: En az `10 Pi`, `%5` ücret (min `1 Pi`), günlük en çok `5.000 Pi`, aynı kişiyle günlük net `10.000 Pi` sınırı ve 60 sn bekleme süresiyle transfer yapar (`1.000 Pi` üstü iki adımlı onay ister; ilk 24 saatteki yeni üyeler transfer yapamaz). Yalnızca <#1559316204030533722> kanalında çalışır.
- **Transfer Bildirimi:** Transfer tamamlandığında alıcıya web sitesinde anlık bildirim (`transfer.received`) gider. Alıcı **Discord üyesiyse** <#1559316204030533722> komut kanalına alıcıyı etiketleyen ve **2 dakika sonra otomatik silinen** kısa bir not (`💸 gönderen -> alıcı: tutar Pi`) düşer. Alıcı **Google (site) üyesiyse** Discord kanalına hiçbir şey yazılmaz, yalnızca site bildirimi gider.
- **`/pi siralama`**: Yalnızca **net servet** (haftalık/aylık) liderlik tablosunu gösterir; kumar kazancı sıralaması yoktur. **`/pi gizlilik`** ile sıralamada gizlenebilirsin.
- **`/pi gecmis`**, **`/pi bilgi`**, **`/pi limit`**, **`/pi mola`**, **`/pi yardim-menu`**: Her kanalda yalnız sana görünür (ephemeral) çalışır.

## Ekonomi Komutları ve Nerede Kullanılır?
- **`/pi`**: Cüzdan, günlük ödül, yardım paketi, transfer, sıralama, geçmiş, limit, mola ve gizlilik komutları (`gunluk`, `gonder`, `siralama` yalnızca <#1559316204030533722> kanalında; diğerleri her yerde ephemeral).
- **`/borsa`**: 24 kurgusal Piyade varlığında alım, satım, emir, portföy, grafik, haber ve piyasa havası (`al`, `sat`, `emir` yalnızca <#1559316204030533722> kanalında; `liste`, `bilgi`, `portfoy`, `emirlerim`, `haber`, `grafik`, `hava` her yerde ephemeral).
- **`/sans`**: **9 kanıtlanabilir adil şans oyunu** (tüm oynanan alt komutlar yalnızca <#1559316204030533722> kanalında; `bilgi` ve `dogrula` her yerde ephemeral).
- **`/ekonomi`**: Yalnızca **Developer** rolüne özel yönetim komutudur (ayrıntıları normal üyelere kapalıdır).
- **Web Sitesi Borsa Paneli**: {{SITE}}/borsa adresinden canlı 24 varlık grafikleri, portföy, emirler, haberler ve 9 şans oyununa tek hesapla erişilebilir.
- **Borsa Haber Kanalı**: Kurgusal borsa haberleri ve küresel piyasa olayları <#1579253490583085076> kanalında otomatik paylaşılır (ayrıca `/borsa haber` ve {{SITE}}/borsa üzerinden okunabilir).

## Kurgusal Borsa Nasıl Çalışır? (/borsa ve Yatırım Tavsiyesi Yasağı)
- **Tamamen Kurgusal ve Rastgele:** Piyade borsasındaki 24 varlığın tamamı kurgusaldır (`PYDH`, `TACM`, `BCNG`, `RYLB`, `SCKE`, `KASS`, `ZRHS`, `BLKP`, `NSNO`, `SLNM`, `KRYH`, `CAYB`, `DNCH`, `LGSP`, `PXLF`, `MEMK`, `RKTG`, `KPKT`, `EJDE`, `ALTF`, `PTLC`, `P10X`, `EVRN`, `HZBN`); gerçek şirket veya hisse değildir. Fiyatlar her 15 saniyede bir kriptografik rastgele motorla güncellenir ve kullanıcıların alım/satımları fiyatı etkilemez.
- **Yatırım Tavsiyesi Verilmez:** Piyade AI hangi hissenin yükseleceğini veya düşeceğini **tahmin edemez ve yatırım tavsiyesi vermez**. "Hangi hisse yükselir?" veya "Ne alayım?" sorularında bu kurgusal oyun piyasasının rastgele çalıştığı, tahmin yapılamayacağı ancak sistemin işleyişinin anlatılabileceği belirtilir.
- **Orantılı Sahiplik:** Yatırılan tutar `A`, güncel fiyat `P` iken `A / P` oranında hisse (mikro adet) alınır; fiyat 2 katına çıkarsa değerin 2 katına çıkar, yarıya inerse yarıya iner ve istediğin an satabilirsin.
- **Ücret, Vergi ve Sınırlar:** Alım ve satımda **`%0,5`** işlem ücreti (en az `1 Pi`) alınır. Yalnızca **satışta elde edilen pozitif kârdan `%2`** oyun vergisi kesilir (zararda vergi yoktur). En küçük işlem `10 Pi`; tek varlıkta üst sınır `50.000 Pi` ve net servetin `%60`'ı (yüksek riskli Tier 3 varlıklarda `%25`'i); işlemler arası `10 sn` bekleme vardır.
- **Emirler, Temettü ve Devre Kesici:** Hesap başı en çok `10` açık emir (`limit_buy`, `limit_sell`, `stop_loss`, `take_profit`, 7 gün geçerli, bakiye baştan kilitlenmez) koyulabilir. Bazı Tier 1–2 varlıklar her **Pazar 20:00 (Europe/Istanbul)** haftalık temettü öder. Bir varlık tek adımda en fazla `±%6` oynar; 15 dakikada `±%20` aşılırsa **devre kesici** devreye girer ve o varlık **2 dakika** işleme kapatılır. `PYDH` sunucudaki kimliksiz genel etkinlikten günde en çok `±%1,5` etkilenir; `TACM` negatif betalı güvenli limandır; `HZBN` günlük sabit `+%0,15` tahakkuk eden tahvildir.

## 9 Şans Oyunu, RTP Oranları ve Kanıtlanabilir Adillik (/sans)
- Tüm şans oyunları kriptografik güvenli rastgelelik (`crypto`) ve **HMAC-SHA256 kanıtlanabilir adillik** kullanır; sonuçlar bakiye, geçmiş, seri, rol veya kimliğe göre ASLA değişmez. Tur başında SHA-256 özeti gösterilir, tur bitince sunucu tohumu açıklanır ve **`/sans dogrula <tur-kimligi>`** ile herkes sonucu bağımsız doğrulayabilir.
- **Bahis Sınırları ve Genel Kurallar:** Alt sınır `10 Pi`, üst sınır `min(oyun sınırı, cüzdanın %25'i)`. Yeni üyeler (ilk 24 saat) en fazla `100 Pi` bahis yapabilir. Oyunlar arası `6 sn` bekleme, oyun başı `1` (toplam `2`) aktif tur sınırı vardır. Bahis alanında sayı veya `%25`, `yarisi`, `hepsi` (üst sınıra kırpılır) yazılabilir.
- **9 Oyun ve Hedef RTP'leri:**
  1. **🪙 Yazı-Tura (`yazitura`):** Max `25.000 Pi`, `%47,5` kazanma, `2.0x` ödeme, **RTP `%95`**. Sonuçta gelen yüz (`🪙 YAZI` veya `👑 TURA`) ve `✅ Bildin` / `❌ Bilemedin` bilgisi net gösterilir (3 karelik dönme animasyonu).
  2. **🎰 Piyade Slot (`slot`):** Max `10.000 Pi`, 3 makara (üçlü ve çift ödemeler, en büyük `250x`), **hedef RTP `%93`**.
  3. **🃏 Blackjack (`blackjack`):** Max `25.000 Pi`, 6 deste, kasa yumuşak 17'de çeker (H17), Blackjack `6:5`, ilk iki kartta İkiye Katla, Bölme/Sigorta yok, `21`'e `21` berabere (`17–18` berabere kasa kazanır), **temel strateji RTP `%94–96`**.
  4. **🚀 Taç Roketi (`roket`):** Max `25.000 Pi`, `1000x` üst sınır, sunucu saati kesindir (gecikme telafisi yok), otomatik çekme destekli, **RTP `%95`**.
  5. **💎 Mayın (`mayin`):** Max `15.000 Pi`, `4×4` ızgara (`2–8` mayın), her güvenli karede yükselen çarpan, **RTP `%95`**.
  6. **🎡 Taç Çarkı (`cark` & `cark-bedava`):** Sabit **48 dilimli** deterministik yerleşim (`v1`, aynı çarpanlar komşu değildir, yüksek çarpanlar çarka dağılmıştır). Bahisli çark max `10.000 Pi`, `0x–25x` (**RTP `%92`**, `>=1x` ~`%45`); kazanılan dilim numarası (`sliceIndex`) kanıt doğrulamasına dahildir. **Günlük Bedava Çark (`/sans cark-bedava`)**: aynı 48 dilimli yapıyla günde 1 kez bahissiz `50–500 Pi` ödül (kayıp limitine sayılmaz, molada da çevrilebilir).
  7. **🎟️ Haftalık Piyango (`piyango`):** Bilet `100 Pi`, haftada en çok `20` bilet, biletler haftalık sıralı numara alır (**`#0001`...**). Çekiliş **Pazar 21:00 (Europe/Istanbul)**. Havuzun `%85`'i 3 kazanana (`%60` / `%20` / `%5`), `%15`'i Kasaya gider. `3`'ten az bilet varsa havuz ve biletler devreder (rollover). **Ödüller çekiliş sonrası kazananların cüzdanına otomatik yatırılır** (ekstra talep/onay gerekmez); sitede kişisel son 8 hafta sonuçları ve anlık çekiliş sonucu bildirimi (`lottery.result`) görülür.
  8. **⚔️ Düello (`duello`):** İki üye arasında max `5.000 Pi`, `%50/%50` adil çekiliş, havuzdan `%5` komisyon Kasaya. Teklif `10 dk` geçerlidir (dolunca iade); günde en çok `10` düello ve çift net sınırı `10.000 Pi`. **Düello Bildirimi:** Alıcı **Discord üyesiyse** (teklif Discord'dan ya da siteden gelse de) <#1559316204030533722> komut kanalına alıcıyı etiketleyen ve `[✅ Kabul Et]` `[✖️ Reddet]` butonlu mesaj düşer; kabul/ret/iptal/süre dolumunda mesaj güncellenir ve butonlar kalkar. Alıcı **Google (site) üyesiyse** Discord'a hiçbir şey yazılmaz, yalnızca site bildirimi gider. İki platformdan kabul tek sefer ve kilitlidir.
  9. **🎫 Piyade Kazı Kazan (`kazikazan`):** **`/sans kazikazan <bilet>`** (bilet fiyatları: **`25`, `50`, `100`, `250 Pi`** — otomatik tamamlama destekli). `3×3` sembol ızgarası + `1` **Çarpan** alanı (`1x %62`, `2x %25`, `3x %10`, `5x %3`). 8 sembol: 👑 Taç (`1000x`, çarpandan etkilenmez), 7️⃣ Yedi (`250x`), 🥓 Bacon (`50x`), 🚂 Tren (`10x`), 🔥 Alev (`5x`), 🛡️ Kalkan (`2x`), 🪙 Pi (`1x`), 🍀 Yonca (`0.5x`). Izgarada **tam 3 aynı sembol** çıkarsa o kademe kazanılır (başka sembol 3+ olmaz, kaybeden biletlerde en çok 2 aynı sembol vardır; yapay yakın kaçırma artırması yapılmaz). Ödeme `floor(bilet × kademe × çarpan)`, tavan **`100.000 Pi`**, hedef **RTP `%91`** (ödeme sıklığı ~`%29,7–%31,1`, bilet fiyatını geri alma `>=%22`, kâr `>=%13`). Kazıma sunucu tarafında gizlidir (açılmayan hücreler sızmaz); Discord'da `3×3` `❓` butonları + `ÇARPAN` + `Hepsini Aç` ile oynanır. **10 dakika** içinde tamamlanmazsa veya bot yeniden başlarsa bilet otomatik tamamlanır (tümü açılır ve ödeme yapılır; iade ile kayıp fırsatçılığı yoktur).

## Sorumlu Oyun: Günlük Kayıp Limiti ve Mola (/pi limit ve /pi mola)
- **Günlük Kayıp Limiti (`/pi limit`):** Varsayılan günlük net oyun kayıp sınırı `10.000 Pi`'dir (`100` – `1.000.000 Pi` arası ayarlanabilir). Limiti **düşürmek anında** geçerlidir; **artırmak güvenlik gereği 24 saat sonra** yürürlüğe girer. Limit dolunca şans oyunları gece `00:00 (Europe/Istanbul)` saatine kadar kilitlenir (borsa ve cüzdan etkilenmez).
- **Geri Alınamaz Mola (`/pi mola`):** `1 saat`, `24 saat`, `7 gün` veya `30 gün` mola başlatılabilir. Başlatılan mola kısaltılamaz veya erken kaldırılamaz. Mola süresince bahisli şans oyunları kapalıdır; ancak günlük bedava çark, cüzdan ve borsa kullanılabilir.
- **Oturum ve Tekrar Koruması:** Kesintisiz 45 dakika oynayınca nazik mola hatırlatması çıkar; aynı oyunda ardışık 3 turdan sonra "Tekrar Oyna" düğmesi kalkar. Yarım kalan turlar (bağlantı kopması/yeniden başlatma) otomatik ve adil biçimde çözülür (Blackjack otomatik Dur, Roket sunucu saatinde çek/patla, Mayın ≥1 kareyse çek / 0 kareyse iade).

## Pi_COİN Ekonomi, Borsa ve Şans Oyunları SSS (30+ Soru)
1. **Pi_COİN gerçek para mı, satabilir miyim?** Hayır. Pi_COİN yalnızca sanal oyun parasıdır; gerçek değeri yoktur, gerçek paraya veya Robux'a çevrilemez.
2. **Pi_COİN ile Pi Network aynı şey mi?** Hayır. Pi_COİN yalnızca Piyade topluluğunun sanal oyun birimidir; Pi Network kripto parasıyla hiçbir ilişkisi yoktur.
3. **Başlangıçta kaç Pi_COİN verilir?** İlk ekonomi komutunda hesabın otomatik açılır ve 5.000 Pi başlangıç bakiyesi tanımlanır.
4. **Günlük ödülü nereden ve ne zaman alırım?** Bot komut kanalında (<#1559316204030533722>) `/pi gunluk` yazarak günde 1 kez (Türkiye saati 00:00'da yenilenir) alabilirsin.
5. **Günlük seri bonusu nasıl işler?** Arka arkaya her gün ödül aldığında taban 1.000 Pi'ye gün başı +100 Pi (en çok +1.000 Pi) eklenir; 36 saat içinde alırsan seri korunur.
6. **Param biterse ne yaparım?** Net servetin 200 Pi'nin altına düşerse `/pi yardim` ile 24 saatte bir 500 Pi yardım paketi alabilir ve `/sans cark-bedava` ile günlük bedava çark çevirebilirsin.
7. **Başka bir üyeye nasıl Pi gönderirim?** <#1559316204030533722> kanalında `/pi gonder <kisi> <miktar>` yazabilirsin (min 10 Pi, %5 ücret, günlük 5.000 Pi sınır).
8. **Yeni üye neden transfer yapamıyor?** Kayıttan sonraki ilk 24 saat güvenlik gereği transfer kapalıdır ve şans oyunlarında bahis üst sınırı 100 Pi'dir.
9. **Liderlik tablosundan gizlenebilir miyim?** Evet, `/pi gizlilik` komutuyla sıralamada adını gizleyebilirsin (piyango duyurusunda da Anonim görünürsün).
10. **Hangi hisse yükselir, hangisini almalıyım?** Bu kurgusal oyun piyasası kriptografik rastgelelikle çalışır; hangi varlığın yükseleceğini tahmin edemem ve yatırım tavsiyesi veremem, ama borsanın nasıl çalıştığını anlatabilirim.
11. **Borsadaki şirketler gerçek mi?** Hayır, 24 varlığın tamamı Piyade temalı tamamen kurgusal oyun varlıklarıdır.
12. **Orantılı sahiplik ne demek?** Bir varlığa 100 Pi yatırdığında o anki fiyata bölünerek mikro adet alırsın; fiyat 2 katına çıkarsa pozisyonun 200 Pi olur, yarıya inerse 50 Pi olur.
13. **Borsada komisyon ve vergi oranı kaç?** Alım ve satımda %0,5 ücret (en az 1 Pi), yalnızca satışta gerçekleşen pozitif kârdan %2 oyun vergisi kesilir.
14. **Zararına satışta vergi kesilir mi?** Hayır, %2 vergi yalnızca pozitif kârdan alınır; zararda vergi yoktur.
15. **Devre kesici (halt) nedir?** Bir varlık 15 dakikada ±%20 hareket ederse otomatik olarak 2 dakika işleme durdurulur; tek adımda en fazla ±%6 oynar.
16. **Limit ve stop-loss emri nasıl çalışır?** `/borsa emir` ile hedef fiyat koyarsın (en çok 10 açık emir, 7 gün geçerli); bakiye emir koyarken kilitlenmez, fiyat değdiğinde gerçekleşir.
17. **Temettü ne zaman ödenir?** Temettülü varlıklara her Pazar 20:00 (Europe/Istanbul) saatinde haftalık temettü otomatik cüzdanına yatar.
18. **Borsa web sitesinde nerede?** {{SITE}}/borsa adresinden canlı fiyat, grafik, portföy, emirler ve şans oyunlarına erişebilirsin.
19. **TACM ve HZBN neden farklı?** TACM negatif betalı güvenli limandır (piyasa düşerken tersine güçlenme eğilimindedir); HZBN günlük sabit +%0,15 tahakkuk eden tahvildir.
20. **PYDH sunucu etkinliğinden nasıl etkilenir?** Sunucudaki kimliksiz genel çevrimiçi ve ses yoğunluğu PYDH temel değerine günde en çok ±%1,5 yumuşak etki eder.
21. **Şans oyunları hileli mi veya kişiye göre ayarlı mı?** Hayır. Tüm oyunlar kriptografik HMAC-SHA256 kanıtlanabilir adillikle çalışır; bakiye, rol veya geçmiş sonucu asla değiştirmez.
22. **Bir oyun turunu nasıl doğrularım?** Tur bitince açıklanan tur kimliğiyle `/sans dogrula <tur-kimligi>` yazarak SHA-256 özetini ve sonucu bağımsız kontrol edebilirsin.
23. **Şans oyunlarında bahis üst sınırı nedir?** Her oyunda kendi üst sınırı ile cüzdanının %25'inden hangisi küçükse o geçerlidir; alt sınır 10 Pi'dir.
24. **Piyade Slot'ta en büyük ödül ve RTP kaç?** Üçlü Taç (👑) 250x öder; hedef RTP %93'tür.
25. **Blackjack kuralları nelerdir?** 6 deste, kasa yumuşak 17'de çeker, Blackjack 6:5 öder, ilk iki kartta İkiye Katla vardır, Bölme/Sigorta yoktur, 21'e 21 beraberedir, 17–18 berabere kasa kazanır (RTP %94–96).
26. **Taç Roketi'nde geç tıklarsam gecikme telafisi var mı?** Hayır. Sunucu saati kesindir; patlamadan sonra ulaşan çekme isteği kayıp sayılır. Gecikmeden etkilenmemek için otomatik çekme çarpanı koyabilirsin.
27. **Mayın oyununda bağlantı koparsa bahsim yanar mı?** Hayır. En az 1 güvenli kare açtıysan mevcut çarpanla otomatik çekilir; hiç kare açmadıysan bahsin tam iade edilir.
28. **Günlük bedava çark moladayken çevrilebilir mi?** Evet, `/sans cark-bedava` bahissiz olduğu için molada bile günde 1 kez çevrilebilir ve kayıp limitine sayılmaz.
29. **Haftalık Piyango ne zaman çekilir, bilet azsa ne olur?** Her Pazar 21:00 (Türkiye saati) çekilir. 3'ten az bilet varsa çekiliş yapılmaz, havuz ve biletler gelecek haftaya devreder.
30. **Düello teklifi kabul edilmezse param ne olur?** Teklif 10 dakika içinde kabul edilmezse veya reddedilirse bahsin otomatik cüzdanına iade edilir.
31. **Günlük kayıp limitimi nasıl değiştiririm?** `/pi limit` ile düşürürsen anında, artırırsan güvenlik gereği 24 saat sonra geçerli olur.
32. **Aldığım molayı erken iptal edebilir miyim?** Hayır, `/pi mola` geri alınamaz ve kısaltılamaz; süre dolunca otomatik açılır.
33. **`/ekonomi` komutunu kim kullanabilir?** `/ekonomi` komutu yalnızca **Developer** rolüne özeldir.

## Piyade Kazı Kazan, 48 Dilim Çark, Piyango, Bildirimler ve Kâr/Zarar SSS
34. **Piyade Kazı Kazan (`/sans kazikazan`) nasıl oynanır, bilet fiyatları nedir?** `25`, `50`, `100` veya `250 Pi` bilet seçersin. `3×3` ızgarada tam 3 aynı sembol çıkarsa o sembolün kademesi (0.5x–1000x) kazanılır; Çarpan (1x–5x) kazanılan bilete uygulanır (**Taç 1000x çarpandan etkilenmez**), tavan 100.000 Pi, hedef RTP %91'dir.
35. **Kazı Kazan biletini 10 dakika içinde bitirmezsem ne olur?** 10 dakika içinde tamamlanmayan veya bot yeniden başlatıldığında açık kalan Kazı Kazan biletleri otomatik olarak tamamen açılır ve kazancı ödenir (iade edilmez).
36. **Taç Çarkı kaç dilimlidir ve aynı çarpanlar yan yana mıdır?** Taç Çarkı sabit 48 dilimli yerleşime (`v1`) sahiptir; aynı çarpanlar birbirine komşu değildir ve kazanılan dilim numarası (`sliceIndex`) kanıt doğrulamasına dahildir.
37. **Haftalık Piyango bilet numaramı nasıl görürüm, ödül nasıl yatar?** Alınan her bilet haftalık sıralı numara (`#0001`...) alır; çekiliş sonrası ödül kazananın cüzdanına otomatik yatırılır, ayrıca talep gerekmez.
38. **Düello veya transfer bildirimi Discord'a ne zaman düşer?** Alıcı Discord üyesiyse <#1559316204030533722> komut kanalına etiketli mesaj gider (düelloda Kabul/Reddet butonları, transferde 2 dk sonra silinen kısa not). Alıcı Google (site) üyesiyse Discord'a hiçbir şey yazılmaz, yalnızca web sitesinde bildirim görür.
39. **Bugünkü kâr/zarar hesabına başlangıç 5.000 Pi veya transferler dahil midir?** Hayır. 5.000 Pi başlangıç sermayesi ve üye transferleri bugünkü kâr/zarar hesabına dahil edilmez; yalnızca Türkiye saati 00:00'dan itibaren oyunlar, borsa (gerçekleşen + gerçekleşmemiş değişim), ödüller ve ücret/vergiler hesaplanır.
