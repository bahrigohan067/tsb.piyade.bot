/**
 * YouTube Duyuru Şablon Havuzu (src/integrations/youtube/templates.js)
 *
 * Yeni şablon eklemek için ilgili türün dizisine tek bir kayıt eklemek yeterlidir:
 *   { title, intro, outro, en }
 * Yer tutucular: {EMOJI_YT}, {EMOJI_PIYADE}, {kind}, {title} (başlığın kendisi `### {title}` satırında).
 * Kurallar: @everyone/@here/rol etiketi YOK, ölçülü emoji, toplam metin 4096 karakter sınırına uygun.
 * Her şablon TR ana metin + altta küçük italik tek satır EN içerir.
 */

const crypto = require('crypto');

const TEMPLATES = {
  video: [
    {
      title: 'Yeni Video Yayında!',
      intro: '{EMOJI_PIYADE} **Piyade World** ailesine yepyeni bir {kind} geldi!',
      outro: '▶️ Hemen izle; beğenmeyi ve kanala abone olmayı unutma. Her izlenme, her beğeni bizim için dev bir motivasyon. 💜',
      en: '🌍 A new Piyade World video is live, watch it now!',
    },
    {
      title: 'Işıklar, Kamera, Piyade!',
      intro: '🎬 Sahne hazır, set kuruldu, yeni bölüm yayında!',
      outro: 'Emeğimizin karşılığı senin desteğin: izle, yorum yap, arkadaşlarına göster. Seni de aramızda görelim! 👑',
      en: '🌍 Lights, camera, Piyade! New video out now.',
    },
    {
      title: 'Taze Video Alarmı!',
      intro: '🔥 Fırından yeni çıktı, hâlâ sıcak sıcak!',
      outro: '{EMOJI_PIYADE} Topluluğumuzun en büyük gücü sensin. İzle, beğen ve bize fikrini yaz. 💬',
      en: '🌍 Fresh from the oven: our newest video is here!',
    },
    {
      title: "Piyade'den Yeni İçerik",
      intro: '✨ Takipçilerimize özel yeni içeriğimiz yayında.',
      outro: 'Kanalımızı büyüten sensin; videoyu izleyip abone olarak bu yolculuğa katılmaya ne dersin? 🚀',
      en: '🌍 New content from Piyade is live. Join the journey!',
    },
    {
      title: 'Sürpriz! Yeni Video',
      intro: '🎉 Sürpriz bitmedi, yeni video geldi!',
      outro: 'Sunucumuzda sohbet edenler, oyun oynayanlar, hep birlikte izleyelim. Bu bir aile işi! 🏰',
      en: '🌍 Surprise! A brand new video just dropped.',
    },
    {
      title: "Piyade Dünyası'ndan Haber Var",
      intro: '📣 Merak edenlere duyurulur: yeni videomuz yayında!',
      outro: 'Uzun veya kısa fark etmez, her video için çok çalışıyoruz. İzleyip destek olursan çok seviniriz. 🙏',
      en: '🌍 News from the Piyade world: a new video is live.',
    },
  ],
  short: [
    {
      title: 'Yeni Shorts Yayında!',
      intro: '{EMOJI_PIYADE} Kısacık ama dopdolu: yeni bir **Shorts** geldi!',
      outro: '⚡ Birkaç saniyeni ayır, izle ve beğen. Küçük videolar, büyük destek! 💜',
      en: '🌍 Short but packed: a new Piyade Shorts is live!',
    },
    {
      title: 'Kısa ve Net: Yeni Shorts',
      intro: '⏱️ Vaktin az mı? Yeni {kind} tam sana göre!',
      outro: 'Kaydırırken bizi de görmen güzel olur. İzle, beğen, arkadaşlarına gönder. 🚀',
      en: '🌍 Quick and sharp: a new Shorts just dropped.',
    },
    {
      title: 'Piyade Shorts Zamanı',
      intro: '🎞️ Kısa ama etkili! Yepyeni bir {kind} yayında.',
      outro: '{EMOJI_PIYADE} Her izlenme bizi motive ediyor. Şimdi göz at, sonra yorumunu bırak. 💬',
      en: '🌍 Piyade Shorts time: short, sweet and brand new!',
    },
  ],
  live: [
    {
      title: 'Canlı Yayındayız!',
      intro: '🔴 **Canlı Yayındayız!** Piyade World şu an ekranlarda.',
      outro: 'Gel, sohbete katıl, bizimle birlikte eğlen. Seni de aramızda görmek isteriz! 👑',
      en: '🌍 We are live right now. Come hang out with us!',
    },
    {
      title: 'Yayın Başladı!',
      intro: '📡 Yayın açıldı, kameralar çalışıyor!',
      outro: '{EMOJI_PIYADE} Hemen katıl, canlı sohbette buluşalım. Topluluk olarak birlikte güzel. 💜',
      en: '🌍 The stream has started. Join the live chat!',
    },
  ],
  premiere: [
    {
      title: 'Prömiyer Yaklaşıyor!',
      intro: '⏰ Yeni bir **prömiyer** planlandı!',
      outro: 'Hatırlatıcıyı aç, zamanı geldiğinde hep birlikte izleyelim. Heyecan bizimle! 🎬',
      en: '🌍 A new premiere is scheduled. Set a reminder!',
    },
    {
      title: 'Prömiyer Geliyor',
      intro: '🍿 Perde açılmak üzere: yeni videomuz prömiyer olarak yayında.',
      outro: '{EMOJI_PIYADE} Birlikte izlemek daha güzel. Sohbette buluşalım! 💬',
      en: '🌍 The curtain is about to rise: our premiere is coming up.',
    },
  ],
};

const KIND_LABEL = { video: 'video', short: 'Shorts', live: 'canlı yayın', premiere: 'prömiyer' };

function normalizeKind(kind) {
  return TEMPLATES[kind] ? kind : 'video';
}

function templateCount(kind) {
  return TEMPLATES[normalizeKind(kind)].length;
}

/**
 * videoId özetinden deterministik şablon seçer (aynı video -> aynı şablon).
 * avoidIndex verilirse (önceki duyuruda kullanılan) art arda aynı şablon çıkmasın diye bir sonrakine kayar.
 */
function chooseTemplateIndex(videoId, kind, avoidIndex = null) {
  const n = templateCount(kind);
  const h = crypto.createHash('sha256').update(String(videoId)).digest().readUInt32BE(0);
  let idx = h % n;
  if (n > 1 && Number.isInteger(avoidIndex) && avoidIndex === idx) idx = (idx + 1) % n;
  return idx;
}

function getTemplate(kind, index) {
  const list = TEMPLATES[normalizeKind(kind)];
  const i = Number.isInteger(index) ? ((index % list.length) + list.length) % list.length : 0;
  return { template: list[i], index: i };
}

module.exports = {
  TEMPLATES,
  KIND_LABEL,
  normalizeKind,
  templateCount,
  chooseTemplateIndex,
  getTemplate,
};
