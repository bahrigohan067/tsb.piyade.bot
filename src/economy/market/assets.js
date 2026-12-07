/**
 * Pi_COİN Kurgusal Borsa Varlık Kataloğu — 24 Piyade Temalı Varlık (src/economy/market/assets.js)
 *
 * Veri odaklı tasarım: Yeni bir varlık eklemek yalnızca bu tabloya tek bir kayıt eklemektir.
 *
 * KOD ÇAKIŞMA DENETİMİ:
 * Gerçek NYSE/NASDAQ/BIST/kripto kodlarıyla (BLK=BlackRock, RKT=Rocket Co., EVR=Evercore,
 * BKN=BlackRock Muni Trust, ALT=Altimmune, KAS=Kaspa, SLN=Silence Therapeutics, PTL=PTL Ltd.,
 * P10=P10 Inc., RYL=Ryland, TAJ=Taj Hotels) çakışmayı ve gerçek marka çağrışımını önlemek için
 * tüm 24 varlık benzersiz 4 karakterli Piyade kodlarıyla tanımlanmıştır.
 */

const SECTORS = Object.freeze({
  holding: { tr: 'Holding', en: 'Holding', emoji: '🏛️' },
  precious: { tr: 'Değerli Maden', en: 'Precious Metals', emoji: '👑' },
  food_logistics: { tr: 'Gıda & Lojistik', en: 'Food & Logistics', emoji: '🥓' },
  tech: { tr: 'Teknoloji', en: 'Technology', emoji: '💻' },
  energy: { tr: 'Enerji', en: 'Energy', emoji: '☀️' },
  insurance: { tr: 'Sigorta', en: 'Insurance', emoji: '🛡️' },
  defense: { tr: 'Savunma', en: 'Defense', emoji: '⚔️' },
  construction: { tr: 'İnşaat', en: 'Construction', emoji: '🧱' },
  consumer_tech: { tr: 'Tüketici Teknolojisi', en: 'Consumer Tech', emoji: '🔭' },
  media: { tr: 'Medya', en: 'Media', emoji: '🎙️' },
  logistics: { tr: 'Lojistik', en: 'Logistics', emoji: '🚚' },
  defensive_food: { tr: 'Gıda (Defansif)', en: 'Food (Defensive)', emoji: '🍵' },
  aviation: { tr: 'Ulaşım', en: 'Aviation', emoji: '✈️' },
  sports: { tr: 'Spor', en: 'Sports', emoji: '🏆' },
  digital: { tr: 'Dijital Varlık', en: 'Digital Assets', emoji: '👾' },
  viral: { tr: 'Topluluk & Viral', en: 'Community & Viral', emoji: '🎭' },
  startup: { tr: 'Girişim', en: 'Venture Startup', emoji: '🚀' },
  experimental: { tr: 'Deneysel Teknoloji', en: 'Experimental Tech', emoji: '🫧' },
  entertainment: { tr: 'Eğlence', en: 'Entertainment', emoji: '🐉' },
  commodity: { tr: 'Emtia', en: 'Commodities', emoji: '🪙' },
  index: { tr: 'Endeks Fonu', en: 'Index Fund', emoji: '📊' },
  bond: { tr: 'Tahvil', en: 'Government Bond', emoji: '📜' },
});

/**
 * 24 kurgusal Piyade varlığı.
 * startPrice: mili Pi (1 Pi = 1000 mili)
 * dailyVol: günlük hedef oynaklık (%)
 */
const DEFAULT_ASSETS = [
  // =========================================================================
  // İLK 3 — SABİT (pinned: true, Tier 1, topluluğun amiral gemisi varlıkları)
  // =========================================================================
  {
    code: 'PYDH',
    name: { tr: 'Piyade Holding', en: 'Piyade Holding' },
    sector: 'holding',
    tier: 1,
    startPrice: 100_000, // 100,00 Pi
    dailyVol: 3.0,
    beta: 0.85,
    sectorBeta: 0.25,
    dividend: { weeklyYieldPct: 0.4 },
    specials: ['server_activity_index'],
    pinned: true,
    lore: {
      tr: 'İlk günlerinde "ER:LC Piyadeleri" adıyla mütevazı bir ekip olarak yola çıkan Piyade Holding, sıfır sermayeyle kurulan en köklü kurgusal topluluk grubudur. Sunucudaki genel canlılık ve ses odası hareketliliği uzun vadede holdingin temel nabzını besler.',
      en: 'Born in its early days as the humble "ER:LC Piyadeleri" crew with zero starting capital, Piyade Holding is the flagship fictional conglomerate of the community. Aggregate server activity gently nudges its long-term pulse.',
    },
  },
  {
    code: 'TACM',
    name: { tr: 'Taç Madencilik ve Kuyumculuk', en: 'Crown Mining & Jewelry' },
    sector: 'precious',
    tier: 1,
    startPrice: 250_000, // 250,00 Pi
    dailyVol: 2.5,
    beta: -0.35, // Negatif beta: güvenli liman
    sectorBeta: 0.2,
    dividend: { weeklyYieldPct: 0.2 },
    specials: ['safe_haven'],
    pinned: true,
    lore: {
      tr: 'Ülkedeki en gelişmiş sunucunun simgesi sayılan kral tacından ilham alan Taç Madencilik, piyasa fırtınalarında yatırımcıların sığındığı kurgusal güvenli limandır. Genel piyasa sarsıldığında çoğu zaman ters yönde güç toplamasıyla tanınır.',
      en: 'Inspired by the royal crown symbolizing the most advanced server in the land, Crown Mining & Jewelry acts as the fictional safe haven during market storms. It often moves counter to broad market panics.',
    },
  },
  {
    code: 'BCNG',
    name: { tr: 'Bacon Gıda ve Lojistik', en: 'Bacon Food & Logistics' },
    sector: 'food_logistics',
    tier: 1,
    startPrice: 80_000, // 80,00 Pi
    dailyVol: 4.0,
    beta: 0.75,
    sectorBeta: 0.3,
    dividend: { weeklyYieldPct: 0.25 },
    specials: ['news_sensitive'],
    pinned: true,
    lore: {
      tr: 'Adını ve ikonik amblemini klasik bir Bacon karakterinden alan Bacon Gıda, Piyade ekonomisinin en bilinen tedarik zincirlerinden biridir. Tedarik rotası ve lezzet haberlerine karşı hızlı tepki vermesiyle ünlüdür.',
      en: 'Drawing its name and emblem from a classic Bacon avatar, Bacon Food & Logistics runs one of the best-known fictional supply chains in Piyade. It reacts briskly to trade route and food-sector headlines.',
    },
  },

  // =========================================================================
  // TIER 2 — ORTA RİSKLİ SEKTÖR ŞİRKETLERİ (11 varlık)
  // =========================================================================
  {
    code: 'RYLB',
    name: { tr: 'Rayline Bulut Sistemleri', en: 'Rayline Cloud Systems' },
    sector: 'tech',
    tier: 2,
    startPrice: 150_000, // 150,00 Pi
    dailyVol: 6.0,
    beta: 1.15,
    sectorBeta: 0.35,
    dividend: { weeklyYieldPct: 0 },
    specials: ['tech_momentum'],
    pinned: false,
    lore: {
      tr: 'Kurucunun Railway dalındaki kesintisiz dağıtım tutkusundan esinlenen Rayline Bulut, düşünebilen sunucu sistemleri ve kurgusal veri hatları işletir. Teknoloji rüzgârlarında hızlı tırmanıp sert düzeltmeler yaşayabilir.',
      en: 'Inspired by the founder’s Railway deployment spirit, Rayline Cloud runs fictional server infrastructure and thinking bot pipelines. It thrives in tech tailwinds and swings sharply during sector rotations.',
    },
  },
  {
    code: 'SCKE',
    name: { tr: 'Sıcak Enerji', en: 'Heatwave Energy' },
    sector: 'energy',
    tier: 2,
    startPrice: 120_000, // 120,00 Pi
    dailyVol: 5.0,
    beta: 0.9,
    sectorBeta: 0.35,
    dividend: { weeklyYieldPct: 0.15 },
    specials: ['seasonal_heat'],
    pinned: false,
    lore: {
      tr: '"Burada havalar sıcak" sözünü güneş panellerine dönüştüren Sıcak Enerji, 30 günlük kurgusal iklim döngüleriyle nefes alır. Sıcak hava dalgası haberleri geldiğinde santraller tam kapasite çalışır.',
      en: 'Turning the local motto "the weather is hot around here" into fictional solar grids, Heatwave Energy follows a 30-day seasonal cycle. Heatwave reports push its fictional output into overdrive.',
    },
  },
  {
    code: 'KASS',
    name: { tr: 'Kalabalık Aile Sigorta', en: 'Big Family Insurance' },
    sector: 'insurance',
    tier: 2,
    startPrice: 95_000, // 95,00 Pi
    dailyVol: 2.0,
    beta: 0.45,
    sectorBeta: 0.2,
    dividend: { weeklyYieldPct: 0.45 },
    specials: ['defensive_dividend'],
    pinned: false,
    lore: {
      tr: '"Biz kalabalık bir aileyiz" anlayışıyla kurulan bu defansif sigorta kooperatifi, düşük oynaklığı ve düzenli haftalık temettüsüyle bilinir. Heyecandan çok istikrarlı birikim arayanların favorisidir.',
      en: 'Founded on the community motto "we are a big family," this defensive fictional insurer is known for low volatility and steady weekly dividends. It appeals to patient players over thrill-seekers.',
    },
  },
  {
    code: 'ZRHS',
    name: { tr: 'Zırh Savunma Sanayi', en: 'Armor Defense Industries' },
    sector: 'defense',
    tier: 2,
    startPrice: 180_000, // 180,00 Pi
    dailyVol: 5.0,
    beta: 0.75,
    sectorBeta: 0.3,
    dividend: { weeklyYieldPct: 0.1 },
    specials: ['event_sensitive'],
    pinned: false,
    lore: {
      tr: 'Kendine güvenen Piyade ekibinin strateji geleneğini yansıtan Zırh Savunma, kurgusal kalkan ve taktik sistemleri geliştirir. Büyük küresel olaylar ve ihale haberleri hisseyi hızla hareketlendirir.',
      en: 'Reflecting the self-confident strategy culture of the Piyade team, Armor Defense builds fictional shields and tactical gear. Major global events and contract stories drive sharp moves.',
    },
  },
  {
    code: 'BLKP',
    name: { tr: 'Blok Yapı Kooperatifi', en: 'Block Builders Cooperative' },
    sector: 'construction',
    tier: 2,
    startPrice: 70_000, // 70,00 Pi
    dailyVol: 4.5,
    beta: 0.95,
    sectorBeta: 0.3,
    dividend: { weeklyYieldPct: 0.2 },
    specials: ['cyclical'],
    pinned: false,
    lore: {
      tr: 'Küp dünyalardan ilham alan Blok Yapı Kooperatifi, yeni yerleşim projeleri ve kurgusal şehir inşaatlarıyla büyür. Ekonomik genişleme dönemlerinde canlanan klasik bir döngüsel varlıktır.',
      en: 'Inspired by blocky sandbox worlds, Block Builders Cooperative constructs fictional estates and grand fortresses. It behaves as a classic cyclical asset that accelerates during market expansions.',
    },
  },
  {
    code: 'NSNO',
    name: { tr: 'Nişan Optik ve Ekipman', en: 'Nisan Optics & Gear' },
    sector: 'consumer_tech',
    tier: 2,
    startPrice: 110_000, // 110,00 Pi
    dailyVol: 6.0,
    beta: 1.05,
    sectorBeta: 0.35,
    dividend: { weeklyYieldPct: 0 },
    specials: [],
    pinned: false,
    lore: {
      tr: 'Hassas nişangâhlar, oyuncu çevre birimleri ve kurgusal optik donanımlar üreten Nişan Optik, yeni ürün tanıtımlarında parlak yükselişler sergiler. Rekabetçi oyuncu sezonlarında talep hızla artar.',
      en: 'Crafting fictional precision optics and esports peripherals, Nisan Optics surges around new gear launches. Competitive tournament seasons regularly stir up brisk trading activity.',
    },
  },
  {
    code: 'SLNM',
    name: { tr: 'Salon Medya ve Yayıncılık', en: 'Salon Media & Broadcasting' },
    sector: 'media',
    tier: 2,
    startPrice: 65_000, // 65,00 Pi
    dailyVol: 5.5,
    beta: 0.95,
    sectorBeta: 0.3,
    dividend: { weeklyYieldPct: 0 },
    specials: ['news_sensitive'],
    pinned: false,
    lore: {
      tr: 'Adını topluluğun ünlü ses salonlarından alan Salon Medya, kurgusal canlı yayın ağları ve oyun belgeselleri üretir. Söylenti ve gündem dalgalarına karşı yüksek duyarlılık taşır.',
      en: 'Named after the community’s bustling voice lounges, Salon Media produces fictional livestreams and gaming shows. Its price moves briskly whenever buzz and rumor cycles heat up.',
    },
  },
  {
    code: 'KRYH',
    name: { tr: 'Kurye Hız Teslimat', en: 'Courier Express Delivery' },
    sector: 'logistics',
    tier: 2,
    startPrice: 90_000, // 90,00 Pi
    dailyVol: 4.0,
    beta: 0.8,
    sectorBeta: 0.3,
    dividend: { weeklyYieldPct: 0.15 },
    specials: [],
    pinned: false,
    lore: {
      tr: 'Piyade haritasının dört bir yanına saniyeler içinde kurgusal paket ulaştıran Kurye Hız, ticaret hacminin barometresidir. Yakıt maliyetleri ve bayram yoğunluğu dönemleri bilançosunu etkiler.',
      en: 'Delivering fictional parcels across the Piyade map at breakneck speed, Courier Express acts as a barometer of trade volume. Fuel costs and festival rushes regularly sway its outlook.',
    },
  },
  {
    code: 'CAYB',
    name: { tr: 'Çay Bahçesi Gıda', en: 'Tea Garden Foods' },
    sector: 'defensive_food',
    tier: 2,
    startPrice: 55_000, // 55,00 Pi
    dailyVol: 2.2,
    beta: 0.35,
    sectorBeta: 0.2,
    dividend: { weeklyYieldPct: 0.35 },
    specials: ['defensive_dividend'],
    pinned: false,
    lore: {
      tr: 'Gece boyu süren sohbetlerin vazgeçilmezi olan Çay Bahçesi Gıda, piyasa çalkantılarında bile sakin kalan defansif bir kurgusal şirkettir. Düzenli temettü geliriyle portföyleri dengeler.',
      en: 'Fueling late-night community chats, Tea Garden Foods is a calm, defensive fictional staple that shrugs off noisy market swings while distributing steady weekly dividends.',
    },
  },
  {
    code: 'DNCH',
    name: { tr: 'Dönence Havayolları', en: 'Tropic Airlines' },
    sector: 'aviation',
    tier: 2,
    startPrice: 140_000, // 140,00 Pi
    dailyVol: 6.5,
    beta: 1.2,
    sectorBeta: 0.35,
    dividend: { weeklyYieldPct: 0 },
    specials: ['cyclical'],
    pinned: false,
    lore: {
      tr: 'Uzak kurgusal rotaları birbirine bağlayan Dönence Havayolları, yakıt fiyatları ve mevsimsel yolculuk dalgalarından güçlü biçimde etkilenir. Boğa dönemlerinde hızla kanatlanır.',
      en: 'Connecting distant fictional skies, Tropic Airlines swings strongly with fuel regimes and holiday travel booms. It tends to soar during broad bull runs and dip quickly in downturns.',
    },
  },
  {
    code: 'LGSP',
    name: { tr: 'Lig Spor Kulübü', en: 'League Sports Club' },
    sector: 'sports',
    tier: 2,
    startPrice: 60_000, // 60,00 Pi
    dailyVol: 7.0,
    beta: 0.85,
    sectorBeta: 0.25,
    dividend: { weeklyYieldPct: 0 },
    specials: ['match_week'],
    pinned: false,
    lore: {
      tr: 'Kurgusal turnuva ve derbi haftalarının yıldızı olan Lig Spor Kulübü, maç sonuçları ve transfer söylentileriyle dalgalanır. Hafta sonu fikstürlerinde işlem hacmi zirveye çıkar.',
      en: 'At the heart of fictional derby weeks and community tournaments, League Sports Club rallies or tumbles on match stories and roster rumors, drawing lively weekend volume.',
    },
  },

  // =========================================================================
  // TIER 3 — YÜKSEK RİSKLİ / YÜKSEK OYNAKLI VARLIKLAR (5 varlık)
  // =========================================================================
  {
    code: 'PXLF',
    name: { tr: 'Piksel Fon', en: 'Pixel Fund' },
    sector: 'digital',
    tier: 3,
    startPrice: 45_000, // 45,00 Pi
    dailyVol: 14.0,
    beta: 1.45,
    sectorBeta: 0.4,
    dividend: { weeklyYieldPct: 0 },
    specials: ['high_vol'],
    pinned: false,
    lore: {
      tr: 'Tamamen kurgusal dijital koleksiyonları temsil eden Piksel Fon, yüksek beta ve sert dalgalanmalarla bilinir. Kısa sürede yüksek kazanç da derin kayıp da üretebilen yüksek riskli bir oyun varlığıdır.',
      en: 'Representing purely fictional pixel collectibles, Pixel Fund packs high beta and swift turbulence. It can deliver dramatic rallies or steep drawdowns in short order.',
    },
  },
  {
    code: 'MEMK',
    name: { tr: 'Meme Kooperatifi', en: 'Meme Cooperative' },
    sector: 'viral',
    tier: 3,
    startPrice: 20_000, // 20,00 Pi
    dailyVol: 18.0,
    beta: 1.35,
    sectorBeta: 0.35,
    dividend: { weeklyYieldPct: 0 },
    specials: ['viral_waves'],
    pinned: false,
    lore: {
      tr: 'Sohbetteki espri rüzgârlarıyla hareket eden Meme Kooperatifi, borsanın en oynak kurgusal varlığıdır. Ani viral sıçramaların ardından aynı hızla geri çekilme dalgaları yaşamasıyla meşhurdur.',
      en: 'Driven by fictional hype storms and community jokes, Meme Cooperative is the wildest ticker on the exchange, notorious for sudden viral surges followed by equally abrupt pullbacks.',
    },
  },
  {
    code: 'RKTG',
    name: { tr: 'Roket Girişim', en: 'Rocket Ventures' },
    sector: 'startup',
    tier: 3,
    startPrice: 35_000, // 35,00 Pi
    dailyVol: 16.0,
    beta: 1.5,
    sectorBeta: 0.4,
    dividend: { weeklyYieldPct: 0 },
    specials: ['rare_moonshot'],
    pinned: false,
    lore: {
      tr: 'Sıfır sermayeli garaj deneylerinden doğan Roket Girişim, nadir ama çok büyük sıçrama ve çakılma riskleri barındırır. Yüksek riskli girişim atmosferini kurgusal borsaya taşır.',
      en: 'Born from fictional zero-capital garage prototypes, Rocket Ventures carries rare, oversized leap and crash jumps, bringing high-stakes startup turbulence to the game market.',
    },
  },
  {
    code: 'KPKT',
    name: { tr: 'Köpük Teknoloji', en: 'Bubble Tech' },
    sector: 'experimental',
    tier: 3,
    startPrice: 50_000, // 50,00 Pi
    dailyVol: 12.0,
    beta: 1.3,
    sectorBeta: 0.35,
    dividend: { weeklyYieldPct: 0 },
    specials: ['bubble_cycle'],
    pinned: false,
    lore: {
      tr: 'Her sezon yeni bir kurgusal "mucize icat" duyuran Köpük Teknoloji, uzun şişme dönemlerinin ardından sert balon patlamalarıyla tanınır. Zamanlama bu varlıkta her şeydir.',
      en: 'Announcing a new fictional "miracle gadget" every cycle, Bubble Tech is famous for long inflation runs followed by sharp 40–70% bubble bursts that repeat over time.',
    },
  },
  {
    code: 'EJDE',
    name: { tr: 'Ejderha Eğlence', en: 'Dragon Entertainment' },
    sector: 'entertainment',
    tier: 3,
    startPrice: 75_000, // 75,00 Pi
    dailyVol: 9.0,
    beta: 1.15,
    sectorBeta: 0.3,
    dividend: { weeklyYieldPct: 0 },
    specials: [],
    pinned: false,
    lore: {
      tr: 'Kurgusal oyun stüdyoları ve temalı eğlence parkları işleten Ejderha Eğlence, büyük oyun çıkışları öncesinde heyecanla yükselir. Gecikme haberlerinde ise sert dalgalanmalar görülür.',
      en: 'Operating fictional game studios and theme parks, Dragon Entertainment builds excitement ahead of major release dates and whipsaws sharply whenever delays make headlines.',
    },
  },

  // =========================================================================
  // EMTİA (2 varlık)
  // =========================================================================
  {
    code: 'ALTF',
    name: { tr: 'Piyade Altın Fonu', en: 'Piyade Gold Fund' },
    sector: 'commodity',
    tier: 1,
    startPrice: 300_000, // 300,00 Pi
    dailyVol: 1.8,
    beta: -0.2,
    sectorBeta: 0.15,
    dividend: { weeklyYieldPct: 0 },
    specials: ['low_vol_commodity'],
    pinned: false,
    lore: {
      tr: 'Kurgusal altın külçelerini temsil eden Piyade Altın Fonu, düşük oynaklığıyla portföylerde sakin bir çıpa görevi görür. Panik günlerinde dayanıklılığıyla öne çıkar.',
      en: 'Tracking fictional gold bars inside the community vault, Piyade Gold Fund serves as a low-volatility anchor that holds steady when riskier assets tumble.',
    },
  },
  {
    code: 'PTLC',
    name: { tr: 'Çöl Petrol', en: 'Desert Crude' },
    sector: 'commodity',
    tier: 2,
    startPrice: 130_000, // 130,00 Pi
    dailyVol: 6.0,
    beta: 0.7,
    sectorBeta: 0.35,
    dividend: { weeklyYieldPct: 0 },
    specials: ['commodity_regime'],
    pinned: false,
    lore: {
      tr: 'Kurgusal kum kuyularından çıkarılan Çöl Petrol, uzun arz-talep rejim döngüleriyle yön bulur. Enerji krizi ve ulaşım patlaması haberleri fiyatı doğrudan etkiler.',
      en: 'Extracted from fictional desert wells, Desert Crude moves in extended supply-and-demand regimes, reacting strongly to energy crunches and transport surges.',
    },
  },

  // =========================================================================
  // ENDEKS FONLARI (2 varlık — bileşenlerden hesaplanır, günlük yeniden dengelenir)
  // =========================================================================
  {
    code: 'P10X',
    name: { tr: 'Piyade 10 Endeksi', en: 'Piyade 10 Index' },
    sector: 'index',
    tier: 1,
    startPrice: 100_000, // 100,00 Pi
    dailyVol: 2.5,
    beta: 1.0,
    sectorBeta: 0.0,
    dividend: { weeklyYieldPct: 0 },
    specials: ['index_top10'],
    pinned: false,
    lore: {
      tr: 'Piyade borsasındaki en büyük 10 kurgusal varlığın değer ağırlıklı bileşimini izleyen amiral endeks fonudur. Tek bir işlemle piyasanın liderlerine dengeli biçimde ortak olmayı simüle eder.',
      en: 'The flagship fictional index fund tracking the value-weighted composite of the 10 largest assets on the exchange, rebalanced daily for broad market exposure.',
    },
  },
  {
    code: 'EVRN',
    name: { tr: 'Evren Endeksi', en: 'Universe Index' },
    sector: 'index',
    tier: 1,
    startPrice: 100_000, // 100,00 Pi
    dailyVol: 3.0,
    beta: 1.0,
    sectorBeta: 0.0,
    dividend: { weeklyYieldPct: 0 },
    specials: ['index_all'],
    pinned: false,
    lore: {
      tr: 'Endeks ve tahvil dışındaki tüm kurgusal şirket ve emtiaları tek sepette toplayan geniş piyasa endeksidir. Bütün Piyade ekonomisinin genel gidişatını anlık olarak yansıtır.',
      en: 'A total-market fictional index combining every non-index company and commodity on the exchange into one basket, reflecting the overall trajectory of the Piyade economy.',
    },
  },

  // =========================================================================
  // TAHVİL (1 varlık — günlük %0.15 sabit getiri + faiz kararlarına duyarlı)
  // =========================================================================
  {
    code: 'HZBN',
    name: { tr: 'Hazine Bonosu', en: 'Treasury Bond' },
    sector: 'bond',
    tier: 1,
    startPrice: 100_000, // 100,00 Pi
    dailyVol: 0.15,
    beta: -0.05,
    sectorBeta: 0.0,
    dividend: { weeklyYieldPct: 0 },
    specials: ['treasury_bond'],
    dailyFixedYieldPct: 0.15,
    pinned: false,
    lore: {
      tr: 'Piyade Merkez Kasası tarafından çıkarılan kurgusal Hazine Bonosu, çok düşük oynaklık yanında günlük sabit %0,15 tahakkuk getirisi sunar. Yalnızca kurgusal faiz kararı olaylarında belirgin seviye değişimi yaşar.',
      en: 'Issued by the fictional Piyade Central Treasury, this low-volatility bond accrues a steady 0.15% daily fictional yield and shifts noticeably only on fictional interest-rate decisions.',
    },
  },
];

// Eski taslak 3 harfli kodların -> yeni 4 harfli çakışmasız kodlara raporu
const CODE_CHANGE_REPORT = Object.freeze({
  PYD: 'PYDH',
  TAJ: 'TACM',
  BKN: 'BCNG',
  RYL: 'RYLB',
  SCK: 'SCKE',
  KAS: 'KASS',
  ZRH: 'ZRHS',
  BLK: 'BLKP',
  NSN: 'NSNO',
  SLN: 'SLNM',
  KRY: 'KRYH',
  CAY: 'CAYB',
  DNC: 'DNCH',
  LGS: 'LGSP',
  PXL: 'PXLF',
  MEM: 'MEMK',
  RKT: 'RKTG',
  KPK: 'KPKT',
  EJD: 'EJDE',
  ALT: 'ALTF',
  PTL: 'PTLC',
  P10: 'P10X',
  EVR: 'EVRN',
  HZB: 'HZBN',
});

/**
 * Varlık tanımını doğrular ve standartlaştırır (Developer /ekonomi piyasa varlik-ekle için de kullanılır).
 */
function normalizeAssetDefinition(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const code = String(raw.code || '')
    .trim()
    .toUpperCase();
  if (!/^[A-Z0-9]{4}$/.test(code)) return null;

  const startPrice = Math.max(1000, Math.floor(Number(raw.startPrice) || 100_000));
  const dailyVol = Math.max(0.05, Math.min(35, Number(raw.dailyVol) || 3));
  const tier = [1, 2, 3].includes(Number(raw.tier)) ? Number(raw.tier) : 2;
  const beta = Number.isFinite(Number(raw.beta)) ? Number(raw.beta) : 0.8;
  const sectorBeta = Number.isFinite(Number(raw.sectorBeta)) ? Number(raw.sectorBeta) : 0.25;
  const sector = SECTORS[raw.sector] ? raw.sector : 'holding';

  return {
    code,
    name: {
      tr: String(raw.name?.tr || raw.name || code).slice(0, 64),
      en: String(raw.name?.en || raw.name?.tr || raw.name || code).slice(0, 64),
    },
    sector,
    tier,
    startPrice,
    dailyVol,
    beta,
    sectorBeta,
    dividend: {
      weeklyYieldPct: Math.max(0, Math.min(5, Number(raw.dividend?.weeklyYieldPct) || 0)),
    },
    dailyFixedYieldPct: Math.max(0, Math.min(2, Number(raw.dailyFixedYieldPct) || 0)),
    specials: Array.isArray(raw.specials) ? [...new Set(raw.specials.map(String))] : [],
    pinned: Boolean(raw.pinned),
    lore: {
      tr: String(raw.lore?.tr || 'Piyade topluluğuna ait kurgusal borsa varlığı.').slice(0, 500),
      en: String(raw.lore?.en || raw.lore?.tr || 'Fictional Piyade community exchange asset.').slice(0, 500),
    },
  };
}

/**
 * Varlıkları sabitlenen ilk 3 üstte, kalanları sektöre ve koda göre sıralar.
 */
function sortAssetsForDisplay(assetList) {
  return [...assetList].sort((a, b) => {
    if (a.pinned && !b.pinned) return -1;
    if (!a.pinned && b.pinned) return 1;
    if (a.pinned && b.pinned) {
      const idxA = DEFAULT_ASSETS.findIndex((x) => x.code === a.code);
      const idxB = DEFAULT_ASSETS.findIndex((x) => x.code === b.code);
      return idxA - idxB;
    }
    if (a.sector !== b.sector) return a.sector < b.sector ? -1 : 1;
    return a.code < b.code ? -1 : a.code > b.code ? 1 : 0;
  });
}

module.exports = {
  SECTORS,
  DEFAULT_ASSETS,
  CODE_CHANGE_REPORT,
  normalizeAssetDefinition,
  sortAssetsForDisplay,
};
