const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  UserSelectMenuBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');

const config = require('../../config');
const database = require('./database');
const { resolveLang, translateToEnglish } = require('./i18n');
const { getMainGuild, getMainMember, userHasAnyMainRole, channelUrl } = require('./crossGuild');
const { getStaffChannel } = require('./staffChannels');

// Yönetim sunucusundaki uyarı paneli bulunamazsa saatlik uyarı sınırı
const STAFF_CH_WARN_INTERVAL_MS = 60 * 60 * 1000;
let lastMissingWarningPanelWarnAt = 0;

const LINE_DIVIDER = '────────────────────────────────────────────────────';

// ==========================================
// KURAL MADDELERİ TABLOSU (M1-M13, D1-D3, Y1-Y5)
// ==========================================
const RULES = {
  // Katılımcı Maddeleri (M1 - M13)
  M1: {
    code: 'M1',
    category: 'participant',
    description: 'Sunucumuzda küfür/hakarete başvurmak. Bununla ilgili içerik paylaşmak.',
    descriptionEn: 'Using profanity/insults on the server or sharing related content.',
    type: 'points',
    points: 2,
    penaltyLabel: '+2 Puan',
    penaltyLabelEn: '+2 Points',
  },
  M2: {
    code: 'M2',
    category: 'participant',
    description: 'Reklam yapmak, hesap/oyun satışı gibi ticari faaliyetlerde bulunmak (Özel mesajda dahil).',
    descriptionEn: 'Advertising or engaging in commercial activities such as account/game sales (including via DM).',
    type: 'ban',
    points: 0,
    penaltyLabel: 'Kalıcı Yasak (Permanent Ban)',
    penaltyLabelEn: 'Permanent Ban',
  },
  M3: {
    code: 'M3',
    category: 'participant',
    description: 'Sunucumuzda düzenlenen etkinliklerde veya yapılacak olan kapışmalarda karşı taraf rahatsız olduğu halde kendini abartı şekilde övmek.',
    descriptionEn: 'Excessive bragging/boasting during events or 1v1 matches when the opponent is uncomfortable.',
    type: 'points',
    points: 1,
    penaltyLabel: '+1 Puan',
    penaltyLabelEn: '+1 Point',
  },
  M4: {
    code: 'M4',
    category: 'participant',
    description: 'Cinsiyet fark etmeksizin taciz içeren davranışlarda bulunmak.',
    descriptionEn: 'Engaging in harassing behavior regardless of gender.',
    type: 'timeout',
    durationDays: 2,
    points: 0,
    penaltyLabel: '2 Gün Timeout',
    penaltyLabelEn: '2 Days Timeout',
  },
  M5: {
    code: 'M5',
    category: 'participant',
    description: "Kanalları amacı dışında kullanmak (Örn: #bot-komut'da sohbet etmek).",
    descriptionEn: 'Using channels outside their intended purpose (e.g., chatting in command channels).',
    type: 'points',
    points: 3,
    penaltyLabel: '+3 Puan',
    penaltyLabelEn: '+3 Points',
  },
  M6: {
    code: 'M6',
    category: 'participant',
    description: 'Cinsel içerikli herhangi bir paylaşım (görsel, yazı, link) yapmak.',
    descriptionEn: 'Sharing any sexually explicit content (images, text, or links).',
    type: 'points',
    points: 8,
    penaltyLabel: '+8 Puan',
    penaltyLabelEn: '+8 Points',
  },
  M7: {
    code: 'M7',
    category: 'participant',
    description: 'Bir kişiye muhattap olmak istemediği sürece ya da kasten kavga ortamı yaratmak.',
    descriptionEn: 'Forcing interaction with someone against their will or intentionally starting arguments/fights.',
    type: 'points',
    points: 4,
    penaltyLabel: '+4 Puan',
    penaltyLabelEn: '+4 Points',
  },
  M8: {
    code: 'M8',
    category: 'participant',
    description: 'Zorbalık yapmak, başka bir üyeyi sunucudan soğutacak davranışlarda bulunmak.',
    descriptionEn: 'Bullying or acting in a way that alienates another member from the server.',
    type: 'points',
    points: 5,
    penaltyLabel: '+5 Puan',
    penaltyLabelEn: '+5 Points',
  },
  M9: {
    code: 'M9',
    category: 'participant',
    description: 'Yönetmenliği bilgisi dışında sunucu üyelerini kendi sunucunuza veya grubunuza davet etmek.',
    descriptionEn: 'Inviting server members to your own server or group without management permission.',
    type: 'yasakli',
    points: 0,
    penaltyLabel: 'Doğrudan Yasaklı',
    penaltyLabelEn: 'Direct Restricted Role (@Yasaklı)',
  },
  M10: {
    code: 'M10',
    category: 'participant',
    description: '+18, cinsel taciz, ırkçılık, cinsiyet/yaş ayrımcılığı içeren içerik paylaşmak.',
    descriptionEn: 'Sharing NSFW/+18 content, sexual harassment, racism, or gender/age discrimination.',
    type: 'timeout',
    durationDays: 1,
    points: 0,
    penaltyLabel: '1 Gün Timeout',
    penaltyLabelEn: '1 Day Timeout',
  },
  M11: {
    code: 'M11',
    category: 'participant',
    description: 'Irkçılık ve her türlü ayrımcılık yapmak.',
    descriptionEn: 'Engaging in racism or any form of discrimination.',
    type: 'timeout',
    durationDays: 1,
    points: 0,
    penaltyLabel: '1 Gün Timeout',
    penaltyLabelEn: '1 Day Timeout',
  },
  M12: {
    code: 'M12',
    category: 'participant',
    description: 'Sunucuda bulunan kişilerin piskolojisini etkileyecek argo, küçümseme ve dalga geçme gibi faliyetler yapmak.',
    descriptionEn: 'Using toxic slang, belittling, or mocking members.',
    type: 'points',
    points: 2,
    penaltyLabel: '+2 Puan',
    penaltyLabelEn: '+2 Points',
  },
  M13: {
    code: 'M13',
    category: 'participant',
    description: 'Sunucuda yapılan etkinliklerde ve kapışmalarda 3. Taraf yazılım kullanmak.',
    descriptionEn: 'Using third-party software (exploits/cheats) in server events or 1v1 matches.',
    type: 'timeout',
    durationDays: 1,
    points: 0,
    penaltyLabel: '1 Gün Timeout',
    penaltyLabelEn: '1 Day Timeout',
  },

  // Düzen / Kanal Maddeleri (D1 - D3)
  D1: {
    code: 'D1',
    category: 'participant',
    description: 'Önemli kanallara (duyuru vb.) anlamsız, boş mesajlar atmak.',
    descriptionEn: 'Sending meaningless or spam messages in important channels.',
    type: 'points',
    points: 3,
    penaltyLabel: '+3 Puan',
    penaltyLabelEn: '+3 Points',
  },
  D2: {
    code: 'D2',
    category: 'participant',
    description: 'Ses kanallarında ses panelini veya sohbet kanallarında sohbeti gereksiz yere çağırmak (spawnlamak).',
    descriptionEn: 'Spamming soundboard in voice channels or spamming text channels.',
    type: 'points',
    points: 3,
    penaltyLabel: '+3 Puan',
    penaltyLabelEn: '+3 Points',
  },
  D3: {
    code: 'D3',
    category: 'participant',
    description: 'Önemli ses kanallarında sürekli yolculuk yaparak gereksiz bildirim yağmuruna sebep olmak.',
    descriptionEn: 'Repeatedly joining and leaving voice channels to cause notification spam.',
    type: 'points',
    points: 3,
    penaltyLabel: '+3 Puan',
    penaltyLabelEn: '+3 Points',
  },

  // Yetkili Maddeleri (Y1 - Y5)
  Y1: {
    code: 'Y1',
    category: 'staff',
    description: 'Yetkisini kendi lehine kullanmak.',
    descriptionEn: 'Using staff permissions for personal advantage.',
    type: 'staff_strip',
    points: 0,
    penaltyLabel: 'Direkt Yetkiler Alınır',
    penaltyLabelEn: 'Immediate Removal of All Staff Roles',
  },
  Y2: {
    code: 'Y2',
    category: 'staff',
    description: 'Sunucudaki katılımcıyı yanlış yönlendirmek.',
    descriptionEn: 'Misleading a server participant/member.',
    type: 'staff_warn',
    points: 0,
    penaltyLabel: '+1 Yetkili Uyarı',
    penaltyLabelEn: '+1 Staff Warning',
  },
  Y3: {
    code: 'Y3',
    category: 'staff',
    description: 'Yanlış işlem yapmak. (Örn: Yanlış uyarı vermek)',
    descriptionEn: 'Performing an incorrect moderation action (e.g., issuing a false warning).',
    type: 'staff_warn',
    points: 0,
    penaltyLabel: '+1 Yetkili Uyarı',
    penaltyLabelEn: '+1 Staff Warning',
  },
  Y4: {
    code: 'Y4',
    category: 'staff',
    description: 'Sunucuda kendini üstün görmek.',
    descriptionEn: 'Acting superior to other members on the server.',
    type: 'staff_warn',
    points: 0,
    penaltyLabel: '+1 Yetkili Uyarı',
    penaltyLabelEn: '+1 Staff Warning',
  },
  Y5: {
    code: 'Y5',
    category: 'staff',
    description: 'Kendinden üst kademeli yetkililerin yönlendirmesini dinlememek/takmamak.',
    descriptionEn: 'Ignoring or disobeying instructions from higher-ranking staff.',
    type: 'staff_warn',
    points: 0,
    penaltyLabel: '+1 Yetkili Uyarı',
    penaltyLabelEn: '+1 Staff Warning',
  },
};

// Otomatik oluşturulacak uyarı rolleri şablonu
const WARNING_ROLE_DEFINITIONS = [
  { key: 'uyari1', name: 'Uyarı 1', color: 0xF1C40F },
  { key: 'uyari2', name: 'Uyarı 2', color: 0xF39C12 },
  { key: 'uyari3', name: 'Uyarı 3', color: 0xE67E22 },
  { key: 'uyari4', name: 'Uyarı 4', color: 0xE74C3C },
  { key: 'uyari5', name: 'Uyarı 5', color: 0xC0392B },
  { key: 'yetkiliUyari1', name: 'Yetkili Uyarı 1', color: 0xFF7675 },
  { key: 'yetkiliUyari2', name: 'Yetkili Uyarı 2', color: 0xD63031 },
  { key: 'yetkiliUyari3', name: 'Yetkili Uyarı 3', color: 0x8B0000 },
  { key: 'yasakli', name: 'Yasaklı', color: 0x2C2F33 },
];

/**
 * Yetki Kontrolü: Sadece Developer (1561777507223601353) ve Yönetmenlik (1559614111128490044)
 */
function hasWarningAuthority(member) {
  if (!member || !member.roles || !member.roles.cache) return false;
  return config.ROLES.WARNING_AUTHORITIES.some((roleId) => member.roles.cache.has(roleId));
}

/**
 * Sadece Developer (1561777507223601353) Kontrolü (/uyari-panel için)
 */
function isDeveloper(member) {
  if (!member || !member.roles || !member.roles.cache) return false;
  return member.roles.cache.has(config.ROLES.DEVELOPER);
}

/**
 * Hedef kullanıcının sunucuda yetkili olup olmadığını kontrol eder
 */
function isTargetStaff(member) {
  if (!member || !member.roles || !member.roles.cache) return false;
  return config.ROLES.STAFF_ROLES_TO_STRIP.some((roleId) => member.roles.cache.has(roleId));
}

/**
 * Etkileşimden ana sunucu nesnesini çözümler (yönetim sunucusunda interaction.guild ana sunucu değildir).
 */
function resolveMainGuildFromInteraction(interaction) {
  const cachedMain = getMainGuild(interaction?.client, config.GUILD_ID);
  if (cachedMain) return cachedMain;
  if (interaction?.guild && String(interaction.guild.id) === String(config.GUILD_ID)) {
    return interaction.guild;
  }
  return null;
}

/**
 * K2: İşlemi yapan kullanıcının yetkisini ANA sunucudaki rollerine göre doğrular.
 */
async function resolveWarningActor(interaction, roleIds = config.ROLES.WARNING_AUTHORITIES) {
  const mainGuild = resolveMainGuildFromInteraction(interaction);
  const userId = interaction?.user?.id || interaction?.member?.id;
  if (!mainGuild || !userId) {
    return { allowed: false, mainGuild: null, mainMember: null, inMainGuild: false };
  }

  // Client önbelleğinde ana sunucu varsa crossGuild üzerinden üye ve rol doğrula
  const cachedMain = getMainGuild(interaction?.client, config.GUILD_ID);
  if (cachedMain) {
    const mainMember = await getMainMember(interaction.client, config.GUILD_ID, userId);
    if (!mainMember) {
      return { allowed: false, mainGuild, mainMember: null, inMainGuild: false };
    }
    const allowed = await userHasAnyMainRole(interaction.client, config.GUILD_ID, userId, roleIds);
    return { allowed, mainGuild, mainMember, inMainGuild: true };
  }

  // Tek sunuculu test/sahte ortamlarda interaction.member doğrudan ana sunucu üyesidir
  const member = interaction.member || null;
  const allowed = Boolean(member?.roles?.cache && (roleIds || []).some((id) => member.roles.cache.has(id)));
  return { allowed, mainGuild, mainMember: member, inMainGuild: Boolean(member) };
}

/**
 * Seçilen hedef kullanıcı için Sözlü veya Resmi Uyarı form modalını açar (ortak yardımcı).
 */
function openWarningFormModal(interaction, mode, targetUserId) {
  if (mode === 'verbal') {
    const modal = new ModalBuilder()
      .setCustomId(`modal_warn_verbal_${targetUserId}`)
      .setTitle('🗣️ Sözlü Uyarı Formu');

    const reasonInput = new TextInputBuilder()
      .setCustomId('warn_verbal_reason')
      .setLabel('Uyarı Sebebini Yazın')
      .setPlaceholder('Örn: Sohbet kanalında gereksiz tartışma uzatmak, lütfen dikkat edelim...')
      .setStyle(TextInputStyle.Paragraph)
      .setMinLength(3)
      .setMaxLength(1000)
      .setRequired(true);

    modal.addComponents(new ActionRowBuilder().addComponents(reasonInput));
    return interaction.showModal(modal);
  }

  const modal = new ModalBuilder()
    .setCustomId(`modal_warn_official_${targetUserId}`)
    .setTitle('⚠️ Resmi Uyarı Formu');

  const codeInput = new TextInputBuilder()
    .setCustomId('warn_rule_code')
    .setLabel('Madde Numarası')
    .setPlaceholder('M1 / D1 / M5 / Y2 vb.')
    .setStyle(TextInputStyle.Short)
    .setMinLength(2)
    .setMaxLength(20)
    .setRequired(true);

  modal.addComponents(new ActionRowBuilder().addComponents(codeInput));
  return interaction.showModal(modal);
}

/**
 * Katılımcı ve Yetkili Uyarı Kademe Rollerini Sunucuda Kontrol Eder, Yoksa Otomatik Oluşturur
 */
async function ensureWarningRoles(guild) {
  if (!guild) return {};

  await guild.roles.fetch().catch(() => {});
  const savedRoles = database.getWarningRoles();
  const updatedRoles = { ...savedRoles };
  let changed = false;

  for (const def of WARNING_ROLE_DEFINITIONS) {
    const configuredId = savedRoles[def.key] || config.ROLES?.WARNING_ROLES_MAP?.[def.key];
    let role = configuredId ? guild.roles.cache.get(configuredId) : null;

    // İsimle kontrol et
    if (!role) {
      role = guild.roles.cache.find(
        (r) => r.name.toLowerCase() === def.name.toLowerCase()
      );
    }

    // Yoksa oluştur
    if (!role) {
      try {
        role = await guild.roles.create({
          name: def.name,
          color: def.color,
          reason: 'Piyade Team | Uyarı Sistemi Otomatik Rol Kurulumu',
        });
        console.log(`[UYARI SİSTEMİ] '${def.name}' rolü otomatik oluşturuldu (ID: ${role.id}).`);
      } catch (err) {
        console.error(`[UYARI SİSTEMİ] '${def.name}' rolü oluşturulamadı:`, err.message);
      }
    }

    if (role && updatedRoles[def.key] !== role.id) {
      updatedRoles[def.key] = role.id;
      changed = true;
    }
  }

  if (changed) {
    database.setWarningRoles(updatedRoles);
  }

  return updatedRoles;
}

/**
 * Toplam puana göre Katılımcı Uyarı Kademesini (0 - 5) hesaplar
 */
function calculateTierFromPoints(points) {
  if (points >= 15) return 5;
  if (points >= 12) return 4;
  if (points >= 9) return 3;
  if (points >= 6) return 2;
  if (points >= 3) return 1;
  return 0;
}

/**
 * Madde numarasını temizler ve RULES tablosundan bulur (Örn: "m1", "M-5", "d 2", "y3")
 */
function resolveRuleCode(rawInput) {
  if (!rawInput) return null;
  const cleaned = String(rawInput)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .trim();

  if (RULES[cleaned]) return RULES[cleaned];

  // Kullanıcının "M1 - küfür" gibi uzun yazması ihtimaline karşı başındaki kodu yakala
  const match = String(rawInput)
    .toUpperCase()
    .trim()
    .match(/^([MDY])\s*[-.]?\s*(\d{1,2})/);
  if (match) {
    const code = `${match[1]}${match[2]}`;
    if (RULES[code]) return RULES[code];
  }

  return null;
}

/**
 * Yönetim sunucusundaki WARNING_PANEL kanalına kurulacak sabit uyarı panelini üretir
 */
function createWarningPanel() {
  const embed = new EmbedBuilder()
    .setTitle('⚠️ Sunucu Uyarı Paneli')
    .setColor(config.COLORS.DANGER)
    .setDescription(
      `${LINE_DIVIDER}\n\n` +
      `### 📋 Yapmanız Gerekenler:\n` +
      `→ Uyarı alacak kişiyi seç.\n` +
      `→ Karşına çıkan madde numarasını doldur.\n` +
      `→ Kanıt görseli varsa yükle.\n\n` +
      `${LINE_DIVIDER}\n\n` +
      `### 📌 Katılımcı Maddeleri: \`M1–M13\`, \`D1–D3\`\n` +
      `> • **M1:** Küfür/hakaret ve içerik paylaşımı *(\`+2 Puan\`)*\n` +
      `> • **M2:** Reklam, hesap/oyun satışı ticari faaliyet *(\`Kalıcı Ban\`)*\n` +
      `> • **M3:** Rakip rahatsız olduğu halde abartı övünmek *(\`+1 Puan\`)*\n` +
      `> • **M4:** Taciz içeren davranışlar *(\`2 Gün Timeout\`)*\n` +
      `> • **M5:** Kanalları amacı dışında kullanmak *(\`+3 Puan\`)*\n` +
      `> • **M6:** Cinsel içerikli paylaşım yapmak *(\`+8 Puan\`)*\n` +
      `> • **M7:** İstenmediği halde muhatap olmak / kavga çıkarmak *(\`+4 Puan\`)*\n` +
      `> • **M8:** Zorbalık ve üyeyi sunucudan soğutmak *(\`+5 Puan\`)*\n` +
      `> • **M9:** İzinsiz sunucu/grup daveti yapmak *(\`Doğrudan Yasaklı\`)*\n` +
      `> • **M10:** +18, cinsel taciz, ırkçılık, ayrımcılık içeriği *(\`1 Gün Timeout\`)*\n` +
      `> • **M11:** Irkçılık ve her türlü ayrımcılık yapmak *(\`1 Gün Timeout\`)*\n` +
      `> • **M12:** Psikoloji bozucu argo, küçümseme ve dalga geçme *(\`+2 Puan\`)*\n` +
      `> • **M13:** Etkinlik ve kapışmalarda 3. taraf yazılım (hile) *(\`1 Gün Timeout\`)*\n` +
      `> • **D1:** Önemli kanallara anlamsız/boş mesaj atmak *(\`+3 Puan\`)*\n` +
      `> • **D2:** Ses panelini veya sohbeti gereksiz spamlamak *(\`+3 Puan\`)*\n` +
      `> • **D3:** Ses kanallarında sürekli gir-çık bildirim yağmuru *(\`+3 Puan\`)*\n\n` +
      `### 🛡️ Yetkili Maddeleri: \`Y1–Y5\`\n` +
      `> • **Y1:** Yetkisini kendi lehine kullanmak *(\`Direkt Yetkiler Alınır\`)*\n` +
      `> • **Y2:** Sunucudaki katılımcıyı yanlış yönlendirmek *(\`+1 Yetkili Uyarı\`)*\n` +
      `> • **Y3:** Yanlış işlem yapmak (Örn: Yanlış uyarı vermek) *(\`+1 Yetkili Uyarı\`)*\n` +
      `> • **Y4:** Sunucuda kendini üstün görmek *(\`+1 Yetkili Uyarı\`)*\n` +
      `> • **Y5:** Üst kademe yetkililerin yönlendirmesini dinlememek *(\`+1 Yetkili Uyarı\`)*\n\n` +
      `${LINE_DIVIDER}`
    )
    .setFooter({
      text: `${config.BRAND_NAME} • Sunucu Disiplin & Uyarı Sistemi`,
    })
    .setTimestamp();

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('btn_warn_verbal')
      .setLabel('🗣️ Sözlü Uyarı Ver')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('btn_warn_official')
      .setLabel('⚠️ Uyarı Ver')
      .setStyle(ButtonStyle.Danger)
  );

  return {
    embeds: [embed],
    components: [row],
  };
}

/**
 * Uyarı Bildirimi Mesaj Şemasını (Log Embed) Üretir (1563923439121604720 Kanalı İçin)
 */
function buildWarningLogPayload(guild, record, memberRolesText) {
  let embedColor = config.COLORS.DANGER; // Katılımcı: Kırmızı
  if (record.type === 'verbal') {
    embedColor = config.COLORS.WARNING_ORANGE; // Sözlü: Turuncu
  } else if (record.type === 'staff') {
    embedColor = config.COLORS.DARK_RED; // Yetkili: Koyu Kırmızı
  }

  const proofFieldText = record.proofUrl
    ? `[Görseli Görüntüle](${record.proofUrl})`
    : 'Eklenmedi';

  const description =
    `👤 **Taraflar**\n` +
    `**Ceza Yiyen Kişi:** <@${record.userId}>\n` +
    `**Yetkili:** <@${record.staffId}>\n\n` +
    `${LINE_DIVIDER}\n\n` +
    `📌 **Kayıt Özet**\n` +
    `**Uyarı ID:** \`#${record.id}\`\n` +
    `**Yetkili:** <@${record.staffId}>\n` +
    `**Ceza Yiyen Kişi:** <@${record.userId}>\n` +
    `**Uyarı Bitiş Tarihi:** ${record.expiresAtText}\n` +
    `**Toplam Uyarı:** ${record.totalWarnings}\n\n` +
    `${LINE_DIVIDER}\n\n` +
    `🚨 **Verilen Uyarı Puanı:**\n` +
    `${record.pointsDisplay}\n\n` +
    `${LINE_DIVIDER}\n\n` +
    `📝 **Uyarı Sebebi:**\n` +
    `${record.reasonDisplay}\n\n` +
    `${LINE_DIVIDER}\n\n` +
    `🏷️ **Rolleri:**\n` +
    `${memberRolesText}\n\n` +
    `${LINE_DIVIDER}\n\n` +
    `📎 **Kanıt**\n` +
    `**Görsel Kanıtı:** ${proofFieldText}\n\n` +
    `\`\`\`\n⚡ Uygulanan İşlem\n${record.actionTaken}\n\`\`\``;

  const embed = new EmbedBuilder()
    .setTitle('⚠️ Uyarı Var!!!')
    .setColor(embedColor)
    .setDescription(description)
    .setFooter({
      text: `Uyarı ID: #${record.id} • © ${new Date().getFullYear()} Piyade Team`,
    })
    .setTimestamp(record.createdAt || Date.now());

  if (guild && guild.iconURL()) {
    embed.setThumbnail(guild.iconURL({ size: 256 }));
  }

  if (record.proofAttachmentName) {
    embed.setImage(`attachment://${record.proofAttachmentName}`);
  } else if (record.proofUrl) {
    embed.setImage(record.proofUrl);
  }

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`btn_warn_log_en_${record.id}`)
      .setLabel('🇬🇧 English')
      .setStyle(ButtonStyle.Secondary)
  );

  return {
    content: `<@${record.userId}>`,
    embeds: [embed],
    components: [row],
  };
}

/**
 * Üyenin mevcut rollerini metin olarak döndürür
 */
function formatMemberRoles(member) {
  if (!member || !member.roles || !member.roles.cache) return '`Rol bulunmuyor`';
  const roles = member.roles.cache
    .filter((r) => r.id !== member.guild.id)
    .sort((a, b) => b.position - a.position)
    .map((r) => `<@&${r.id}>`);

  if (roles.length === 0) return '`Rol bulunmuyor`';
  return roles.slice(0, 15).join(', ') + (roles.length > 15 ? ` (+${roles.length - 15})` : '');
}

/**
 * 1. Adım: "[ 🗣️ Sözlü Uyarı Ver ]" veya "[ ⚠️ Uyarı Ver ]" Butonuna Basıldığında
 * Yönetim sunucusunda UserSelect ana sunucu üyelerini listelemediği için "🔍 Üye Bul" düğmesi açılır.
 */
async function handleWarningButton(interaction, mode) {
  const auth = await resolveWarningActor(interaction, config.ROLES.WARNING_AUTHORITIES);
  if (!auth.allowed) {
    return interaction.reply({
      content: '❌ Bu işlem için ana sunucuda yetkili rolüne sahip olmalısın.',
      ephemeral: true,
    });
  }

  const safeMode = mode === 'verbal' ? 'verbal' : 'official';
  const isVerbal = safeMode === 'verbal';

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`btn_warn_find:${safeMode}`)
      .setLabel('🔍 Üye Bul')
      .setStyle(ButtonStyle.Primary)
  );

  return interaction.reply({
    content: isVerbal
      ? '🗣️ **Sözlü Uyarı İşlemi**\nAna sunucudan hedef üyeyi bulmak için **🔍 Üye Bul** düğmesine tıklayıp kullanıcı kimliği (ID) veya kullanıcı adı girin:'
      : '⚠️ **Resmi Uyarı İşlemi**\nAna sunucudan hedef üyeyi bulmak için **🔍 Üye Bul** düğmesine tıklayıp kullanıcı kimliği (ID) veya kullanıcı adı girin:',
    components: [row],
    ephemeral: true,
  });
}

/**
 * 1B. Adım: "[ 🔍 Üye Bul ]" Düğmesine Tıklandığında Arama Modalını Açar
 */
async function handleWarningFindButton(interaction, mode) {
  const auth = await resolveWarningActor(interaction, config.ROLES.WARNING_AUTHORITIES);
  if (!auth.allowed) {
    return interaction.reply({
      content: '❌ Bu işlem için ana sunucuda yetkili rolüne sahip olmalısın.',
      ephemeral: true,
    });
  }

  const safeMode = mode === 'verbal' ? 'verbal' : 'official';
  const modal = new ModalBuilder()
    .setCustomId(`modal_warn_find:${safeMode}`)
    .setTitle('🔍 Ana Sunucuda Üye Bul');

  const queryInput = new TextInputBuilder()
    .setCustomId('warn_find_query')
    .setLabel('Kullanıcı kimliği veya kullanıcı adı')
    .setPlaceholder('Örn: 155931... veya kullanici_adi')
    .setStyle(TextInputStyle.Short)
    .setMinLength(2)
    .setMaxLength(64)
    .setRequired(true);

  modal.addComponents(new ActionRowBuilder().addComponents(queryInput));
  return interaction.showModal(modal);
}

/**
 * 1C. Adım: Üye Bul Modal Gönderildiğinde Ana Sunucuda Üyeyi Arar
 */
async function handleWarningFindModalSubmit(interaction, mode) {
  const auth = await resolveWarningActor(interaction, config.ROLES.WARNING_AUTHORITIES);
  if (!auth.allowed) {
    return interaction.reply({
      content: '❌ Bu işlem için ana sunucuda yetkili rolüne sahip olmalısın.',
      ephemeral: true,
    });
  }

  await interaction.deferReply({ ephemeral: true });

  const safeMode = mode === 'verbal' ? 'verbal' : 'official';
  const mainGuild = auth.mainGuild || resolveMainGuildFromInteraction(interaction);
  if (!mainGuild) {
    return interaction.editReply({
      content: '❌ Ana sunucuya şu anda erişilemiyor.',
    });
  }

  const rawQuery = interaction.fields.getTextInputValue('warn_find_query').trim();
  const cleanIdMatch = rawQuery.match(/^<@!?(\d{15,22})>$/);
  const numericQuery = cleanIdMatch ? cleanIdMatch[1] : /^\d{15,22}$/.test(rawQuery) ? rawQuery : null;

  let matches = [];
  if (numericQuery) {
    const member = await mainGuild.members.fetch(numericQuery).catch(() => null);
    if (member) matches = [member];
  } else {
    if (typeof mainGuild.members?.search === 'function') {
      const found = await mainGuild.members.search({ query: rawQuery, limit: 5 }).catch(() => null);
      if (found) matches = Array.from(found.values());
    }
    // Arama desteği olmayan veya eksik döndüren test ortamları için önbellek yedeği
    if (matches.length === 0 && typeof mainGuild.members?.search !== 'function' && mainGuild.members?.cache) {
      const needle = rawQuery.toLowerCase();
      for (const m of mainGuild.members.cache.values()) {
        const u = (m.user?.username || '').toLowerCase();
        const g = (m.user?.globalName || '').toLowerCase();
        const d = (m.displayName || '').toLowerCase();
        if (u.includes(needle) || g.includes(needle) || d.includes(needle)) {
          matches.push(m);
          if (matches.length >= 5) break;
        }
      }
    }
  }

  if (matches.length === 0) {
    return interaction.editReply({
      content: '❌ Bu üye ana sunucuda bulunamadı.',
    });
  }

  const candidates = matches.filter((m) => !m.user?.bot);
  if (candidates.length === 0) {
    return interaction.editReply({
      content: '❌ Botlara uyarı verilemez!',
    });
  }

  if (candidates.length === 1) {
    const target = candidates[0];
    const disp = target.displayName || target.user?.globalName || target.user?.username || target.id;
    const uname = target.user?.username || target.user?.tag || target.id;

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`btn_warn_open:${safeMode}:${target.id}`)
        .setLabel('📝 Uyarı Formunu Aç')
        .setStyle(ButtonStyle.Primary)
    );

    return interaction.editReply({
      content:
        `👤 **Hedef Üye Bulundu**\n` +
        `<@${target.id}> • ${disp} (@${uname}) • ${target.id}\n\n` +
        `Devam etmek ve uyarı sebebini/maddesini girmek için **📝 Uyarı Formunu Aç** düğmesine tıklayın:`,
      components: [row],
      allowedMentions: { parse: [] },
    });
  }

  const topFive = candidates.slice(0, 5);
  const selectMenu = new StringSelectMenuBuilder()
    .setCustomId(`select_warn_pick:${safeMode}`)
    .setPlaceholder('Uyarı verilecek üyeyi seçin...')
    .addOptions(
      topFive.map((m) => {
        const disp = m.displayName || m.user?.globalName || m.user?.username || m.id;
        const uname = m.user?.username || m.id;
        return new StringSelectMenuOptionBuilder()
          .setLabel(`${disp} (@${uname})`.slice(0, 100))
          .setDescription(`ID: ${m.id}`.slice(0, 100))
          .setValue(String(m.id));
      })
    );

  return interaction.editReply({
    content: `🔍 **${topFive.length} eşleşen üye bulundu.** Lütfen aşağıdan hedef üyeyi seçin:`,
    components: [new ActionRowBuilder().addComponents(selectMenu)],
  });
}

/**
 * 1D. Adım: Tek sonuçta "[ 📝 Uyarı Formunu Aç ]" Düğmesine Tıklandığında Modalı Açar
 */
async function handleWarningOpenButton(interaction, mode, targetUserId) {
  const auth = await resolveWarningActor(interaction, config.ROLES.WARNING_AUTHORITIES);
  if (!auth.allowed) {
    return interaction.reply({
      content: '❌ Bu işlem için ana sunucuda yetkili rolüne sahip olmalısın.',
      ephemeral: true,
    });
  }

  const mainGuild = auth.mainGuild || resolveMainGuildFromInteraction(interaction);
  const targetMember = mainGuild
    ? await mainGuild.members.fetch(String(targetUserId)).catch(() => null)
    : null;
  if (!targetMember) {
    return interaction.reply({
      content: '❌ Bu üye ana sunucuda bulunamadı.',
      ephemeral: true,
    });
  }
  if (targetMember.user?.bot) {
    return interaction.reply({
      content: '❌ Botlara uyarı verilemez!',
      ephemeral: true,
    });
  }

  const safeMode = mode === 'verbal' ? 'verbal' : 'official';
  return openWarningFormModal(interaction, safeMode, targetUserId);
}

/**
 * 1E. Adım: Çoklu Arama Sonucunda StringSelect'ten Üye Seçildiğinde Modalı Açar
 */
async function handleWarningPickSelect(interaction, mode) {
  const auth = await resolveWarningActor(interaction, config.ROLES.WARNING_AUTHORITIES);
  if (!auth.allowed) {
    return interaction.reply({
      content: '❌ Bu işlem için ana sunucuda yetkili rolüne sahip olmalısın.',
      ephemeral: true,
    });
  }

  const targetUserId = interaction.values?.[0];
  if (!targetUserId) {
    return interaction.reply({
      content: '❌ Geçerli bir üye seçilemedi.',
      ephemeral: true,
    });
  }

  const mainGuild = auth.mainGuild || resolveMainGuildFromInteraction(interaction);
  const targetMember = mainGuild
    ? await mainGuild.members.fetch(String(targetUserId)).catch(() => null)
    : null;
  if (!targetMember) {
    return interaction.reply({
      content: '❌ Bu üye ana sunucuda bulunamadı.',
      ephemeral: true,
    });
  }
  if (targetMember.user?.bot) {
    return interaction.reply({
      content: '❌ Botlara uyarı verilemez!',
      ephemeral: true,
    });
  }

  const safeMode = mode === 'verbal' ? 'verbal' : 'official';
  return openWarningFormModal(interaction, safeMode, targetUserId);
}

/**
 * 2. Adım (Geriye dönük): UserSelect ile Kullanıcı Seçildiğinde İlgili Modal'ı Aç
 */
async function handleWarningUserSelected(interaction, mode) {
  const auth = await resolveWarningActor(interaction, config.ROLES.WARNING_AUTHORITIES);
  if (!auth.allowed) {
    return interaction.reply({
      content: '❌ Bu işlem için ana sunucuda yetkili rolüne sahip olmalısın.',
      ephemeral: true,
    });
  }

  const targetUserId = interaction.values[0];
  const targetUser = interaction.users?.get?.(targetUserId);

  if (targetUser && targetUser.bot) {
    return interaction.reply({
      content: '❌ Botlara uyarı verilemez!',
      ephemeral: true,
    });
  }

  const safeMode = mode === 'verbal' ? 'verbal' : 'official';
  return openWarningFormModal(interaction, safeMode, targetUserId);
}

/**
 * Kanıt ekleme buton satırını üretir
 */
function buildProofPromptRow(warnId) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`btn_warn_proof_upload_${warnId}`)
      .setLabel('📎 Görsel Yükle')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`btn_warn_proof_skip_${warnId}`)
      .setLabel('⏩ Pas Geç')
      .setStyle(ButtonStyle.Secondary)
  );
}

/**
 * Uyarı Hiyerarşisi Doğrulaması
 * - Kimse kendine uyarı veremez.
 * - Hedefin en yüksek rolü, işlemi yapanınkine eşit veya üstteyse reddet (403).
 * - Developer > Yönetmenlik > diğerleri.
 * - Developer istisna: kendisi dışında herkese verebilir.
 */
function checkWarningHierarchy(actorMember, targetMember) {
  if (!actorMember || !targetMember) {
    return { allowed: false, status: 400, message: 'Geçersiz yetkili veya hedef üye.' };
  }

  // 1. Kimse kendine uyarı veremez
  if (actorMember.id === targetMember.id) {
    return { allowed: false, status: 403, message: 'Kendinize uyarı veremezsiniz!' };
  }

  const isActorDev = isDeveloper(actorMember);

  // 2. Developer istisna: kendisi dışında herkese verebilir!
  if (isActorDev) {
    return { allowed: true };
  }

  // 3. Developer değilse en az Yönetmenlik olmalıdır
  if (!hasWarningAuthority(actorMember)) {
    return { allowed: false, status: 403, message: 'Uyarı verme yetkiniz bulunmuyor (Yönetmenlik veya Developer gereklidir)!' };
  }

  // Hedef Developer ise reddet
  if (isDeveloper(targetMember)) {
    return { allowed: false, status: 403, message: 'Developer rolündeki bir yetkiliye uyarı veremezsiniz!' };
  }

  // Hedef Yönetmenlik ise reddet (eşit yetki)
  if (hasWarningAuthority(targetMember)) {
    return { allowed: false, status: 403, message: 'Eşit veya daha üst yetkiye (Yönetmenlik) sahip bir yetkiliye uyarı veremezsiniz!' };
  }

  // Hedefin en yüksek rolü aktörünkine eşit veya üstteyse reddet
  if (targetMember.roles.highest.position >= actorMember.roles.highest.position) {
    return { allowed: false, status: 403, message: 'Sizden eşit veya daha yüksek roldeki bir üyeye uyarı veremezsiniz!' };
  }

  return { allowed: true };
}

/**
 * Sözlü Uyarı Verir (Discord & Web API ortak çekirdek fonksiyon)
 */
async function executeVerbalWarning({ guild, targetMember, staffUser, staffMember, reason, source = 'discord' }) {
  const targetUserId = targetMember.id;
  const staffId = staffUser.id;
  const staffTag = staffUser.tag || staffUser.username;

  const userStats = database.getUserWarningStats(targetUserId);
  const newTotalWarnings = (userStats.totalWarnings || 0) + 1;

  database.setUserWarningStats(targetUserId, {
    totalWarnings: newTotalWarnings,
  });

  const warnId = database.generateWarningId();
  const memberRolesText = formatMemberRoles(targetMember);

  const record = database.saveWarningRecord({
    id: warnId,
    type: 'verbal',
    userId: targetUserId,
    staffId,
    staffTag,
    ruleCode: 'SÖZLÜ',
    reason,
    reasonDisplay: `🗣️ Sözlü İhtar — ${reason}`,
    pointsAdded: 0,
    previousPoints: userStats.points || 0,
    newPoints: userStats.points || 0,
    previousTier: userStats.tier || 0,
    newTier: userStats.tier || 0,
    previousStaffWarnings: userStats.staffWarnings || 0,
    newStaffWarnings: userStats.staffWarnings || 0,
    totalWarnings: newTotalWarnings,
    pointsDisplay: `0 Puan (Toplam: ${userStats.points || 0})`,
    expiresAtText: 'Sözlü İhtar (Puansız)',
    actionTaken: 'Sözlü uyarı sicile işlendi (0 Puan, Rolsüz).',
    memberRolesSnapshot: memberRolesText,
    strippedRoles: [],
    appliedTimeout: false,
    appliedBan: false,
    appliedSuspended: false,
    proofUrl: null,
    source,
    logChannelId: config.CHANNELS.WARNING_LOG,
    logMessageId: null,
    createdAt: Date.now(),
  });

  // Uyarı Log Kanalına Gönder
  const logChannel =
    guild.channels.cache.get(config.CHANNELS.WARNING_LOG) ||
    (await guild.channels.fetch(config.CHANNELS.WARNING_LOG).catch(() => null));

  if (logChannel) {
    const payload = buildWarningLogPayload(guild, record, memberRolesText);
    const sentMsg = await logChannel.send(payload).catch(() => null);
    if (sentMsg) {
      database.updateWarningRecord(warnId, { logMessageId: sentMsg.id });
    }
  }

  // Kullanıcıya DM Bildirimi
  try {
    const isEn = resolveLang(targetMember) === 'en';
    await targetMember.user.send({
      embeds: [
        new EmbedBuilder()
          .setTitle(isEn ? '🗣️ You Received a Verbal Warning' : '🗣️ Sözlü Uyarı Aldınız')
          .setColor(config.COLORS.WARNING_ORANGE)
          .setDescription(
            isEn
              ? `You have received a verbal warning in **${guild.name}** from staff member <@${staffId}>.\n\n` +
                `📝 **Reason:** ${reason}\n` +
                `📌 **Warning ID:** \`#${warnId}\`\n\n` +
                `*This verbal warning adds 0 penalty points, but it has been recorded in your history. Please follow the server rules.*`
              : `**${guild.name}** sunucusunda yetkili <@${staffId}> tarafından sözlü olarak uyarıldınız.\n\n` +
                `📝 **Sebep:** ${reason}\n` +
                `📌 **Uyarı ID:** \`#${warnId}\`\n\n` +
                `*Bu uyarı puan eklemez ancak sicilinize kaydedilmiştir. Lütfen kurallara özen gösterin.*`
          )
          .setTimestamp(),
      ],
    }).catch(() => {});
  } catch (e) {}

  return {
    success: true,
    warnId,
    record,
    newStats: database.getUserWarningStats(targetUserId),
  };
}

/**
 * Resmi Uyarı Verir (Discord & Web API ortak çekirdek fonksiyon)
 */
async function executeOfficialWarning({ guild, targetMember, staffUser, staffMember, ruleCode, source = 'discord' }) {
  const rule = resolveRuleCode(ruleCode);
  if (!rule) {
    return {
      success: false,
      error: 'Geçersiz madde numarası! Katılımcı: M1-M13, D1-D3 | Yetkili: Y1-Y5',
    };
  }

  const targetUserId = targetMember.id;
  const staffId = staffUser.id;
  const staffTag = staffUser.tag || staffUser.username;

  // Uyarı kademesi rollerinin hazır olduğundan emin ol
  const warningRoles = await ensureWarningRoles(guild);
  const memberRolesBefore = formatMemberRoles(targetMember);
  const userStats = database.getUserWarningStats(targetUserId);

  const previousPoints = userStats.points || 0;
  const previousTier = userStats.tier || 0;
  const previousStaffWarnings = userStats.staffWarnings || 0;
  const previousSuspendedUntil = userStats.suspendedUntil || null;
  const newTotalWarnings = (userStats.totalWarnings || 0) + 1;

  let newPoints = previousPoints;
  let newTier = previousTier;
  let newStaffWarnings = previousStaffWarnings;
  let newSuspendedUntil = previousSuspendedUntil;

  let warnType = 'participant';
  let pointsDisplay = '';
  let expiresAtText = 'Kalıcı';
  const actionsList = [];
  const strippedRoles = [];
  let appliedTimeout = false;
  let appliedBan = false;
  let appliedSuspended = false;

  // A) YETKİLİ MADDELERİ (Y1 - Y5)
  if (rule.category === 'staff') {
    warnType = 'staff';

    const staffWarningRoleIds = [
      warningRoles.yetkiliUyari1,
      warningRoles.yetkiliUyari2,
      warningRoles.yetkiliUyari3,
    ].filter(Boolean);

    if (rule.type === 'staff_strip') {
      // Y1: Direkt Tüm Yetkiler Alınır
      pointsDisplay = `Ağır Yetki İhlali (Y1)`;
      expiresAtText = 'Kalıcı';

      const rolesToStrip = targetMember.roles.cache
        .filter(
          (r) =>
            config.ROLES.STAFF_ROLES_TO_STRIP.includes(r.id) ||
            staffWarningRoleIds.includes(r.id)
        )
        .map((r) => r.id);

      if (rolesToStrip.length > 0) {
        strippedRoles.push(...rolesToStrip);
        await targetMember.roles
          .remove(rolesToStrip, `Y1 İhlali: Yetkiler alındı (Yetkili: ${staffTag})`)
          .catch(() => {});
      }
      actionsList.push('Ağır yetki ihlali (Y1): Kullanıcının tüm yetki rolleri anında alındı.');
    } else {
      // Y2 - Y5: +1 Yetkili Uyarı
      newStaffWarnings = previousStaffWarnings + 1;
      pointsDisplay = `+1 Yetkili Uyarı (Toplam: ${newStaffWarnings}/4)`;
      expiresAtText = 'Kalıcı';

      const existingStaffWarnRoles = targetMember.roles.cache
        .filter((r) => staffWarningRoleIds.includes(r.id))
        .map((r) => r.id);
      if (existingStaffWarnRoles.length > 0) {
        await targetMember.roles.remove(existingStaffWarnRoles).catch(() => {});
      }

      if (newStaffWarnings >= 4) {
        // 4. İhlal (Sınır Aşımı): Tüm yetkiler alınır
        const rolesToStrip = targetMember.roles.cache
          .filter((r) => config.ROLES.STAFF_ROLES_TO_STRIP.includes(r.id))
          .map((r) => r.id);

        if (rolesToStrip.length > 0) {
          strippedRoles.push(...rolesToStrip);
          await targetMember.roles
            .remove(rolesToStrip, `4. Yetkili Uyarısı Sınır Aşımı (Yetkili: ${staffTag})`)
            .catch(() => {});
        }
        actionsList.push('4. Yetkili Uyarısı (Sınır Aşımı): Tüm yetki ve yönetim rolleri geri alındı!');
      } else {
        const targetRoleKey = `yetkiliUyari${newStaffWarnings}`;
        const roleIdToGive = warningRoles[targetRoleKey];
        if (roleIdToGive) {
          await targetMember.roles
            .add(roleIdToGive, `Yetkili Uyarı ${newStaffWarnings} verildi`)
            .catch(() => {});
        }
        actionsList.push(`Yetkili Uyarı ${newStaffWarnings} rolü verildi.`);
      }
    }
  }
  // B) KATILIMCI MADDELERİ (M1 - M13, D1 - D3)
  else {
    warnType = 'participant';

    // 1. Doğrudan Kalıcı Ban (M2)
    if (rule.type === 'ban') {
      pointsDisplay = `Özel Yaptırım (Kalıcı Ban)`;
      expiresAtText = 'Kalıcı';
      appliedBan = true;

      try {
        const isTargetEn = resolveLang(targetMember) === 'en';
        await targetMember.user.send(
          isTargetEn
            ? `🔨 You have been permanently banned from **${guild.name}** for violating rule **${rule.code} — ${rule.descriptionEn || rule.description}**.`
            : `🔨 **${guild.name}** sunucusundan **${rule.code} — ${rule.description}** sebebiyle kalıcı olarak yasaklandınız.`
        ).catch(() => {});
        await targetMember.ban({
          reason: `${rule.code}: ${rule.description} (Yetkili: ${staffTag})`,
        });
        actionsList.push('Kullanıcı sunucudan kalıcı olarak yasaklandı (Permanent Ban).');
      } catch (banErr) {
        actionsList.push(`Ban uygulanırken yetki hatası oluştu: ${banErr.message}`);
      }
    }
    // 2. Doğrudan Yasaklı Rolü (M9)
    else if (rule.type === 'yasakli') {
      pointsDisplay = `Özel Yaptırım (Doğrudan Yasaklı)`;
      expiresAtText = 'Kalıcı';

      const removableRoles = targetMember.roles.cache
        .filter((r) => r.id !== guild.id && !r.managed)
        .map((r) => r.id);

      if (removableRoles.length > 0) {
        strippedRoles.push(...removableRoles);
        await targetMember.roles
          .remove(removableRoles, `${rule.code}: Doğrudan Yasaklı izolasyonu`)
          .catch(() => {});
      }

      const yasakliRoleId = warningRoles.yasakli || config.ROLES.SUSPENDED;
      if (yasakliRoleId) {
        await targetMember.roles
          .add(yasakliRoleId, `${rule.code}: Doğrudan Yasaklı rolü verildi`)
          .catch(() => {});
      }
      actionsList.push('Kullanıcının tüm rolleri alındı ve @Yasaklı rolü verilerek izole edildi.');
    }
    // 3. Sabit Zaman Aşımı / Timeout (M4, M10, M11, M13)
    else if (rule.type === 'timeout') {
      const days = rule.durationDays || 1;
      const timeoutMs = days * 24 * 60 * 60 * 1000;
      const expireDate = new Date(Date.now() + timeoutMs);

      pointsDisplay = `0 Puan (Doğrudan ${days} Gün Timeout)`;
      expiresAtText = expireDate.toLocaleDateString('tr-TR');

      try {
        await targetMember.timeout(
          timeoutMs,
          `${rule.code}: ${rule.description} (Yetkili: ${staffTag})`
        );
        appliedTimeout = true;
        actionsList.push(`Puan işletilmeden doğrudan ${days} Gün Timeout (Zaman Aşımı) uygulandı.`);
      } catch (timeErr) {
        actionsList.push(`Timeout uygulanırken yetki hatası: ${timeErr.message}`);
      }
    }
    // 4. Puanlı Kurallar (M1, M3, M5, M6, M7, M8, M12, D1, D2, D3)
    else if (rule.type === 'points') {
      newPoints = previousPoints + rule.points;
      newTier = calculateTierFromPoints(newPoints);

      const amnestyDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
      expiresAtText = amnestyDate.toLocaleDateString('tr-TR');
      pointsDisplay = `+${rule.points} Puan (Toplam: ${newPoints})`;

      const tierRoleIds = [
        warningRoles.uyari1,
        warningRoles.uyari2,
        warningRoles.uyari3,
        warningRoles.uyari4,
        warningRoles.uyari5,
      ].filter(Boolean);

      if (newTier === 0) {
        actionsList.push(`Ceza puanı işlendi (${newPoints} Puan — Kademe 0, henüz uyarı rolü verilmedi).`);
      } else {
        const targetTierRoleId = warningRoles[`uyari${newTier}`];
        const toRemove = targetMember.roles.cache
          .filter((r) => tierRoleIds.includes(r.id) && r.id !== targetTierRoleId)
          .map((r) => r.id);

        if (toRemove.length > 0) {
          await targetMember.roles.remove(toRemove, 'Uyarı kademesi yükseldi').catch(() => {});
        }

        if (targetTierRoleId && !targetMember.roles.cache.has(targetTierRoleId)) {
          await targetMember.roles
            .add(targetTierRoleId, `Uyarı kademesi: Uyarı ${newTier}`)
            .catch(() => {});
        }
        actionsList.push(`Uyarı ${newTier} rolü verildi.`);
      }

      // 10 Puan Kritik Eşiği: Otomatik +3 Gün Timeout
      if (newPoints >= 10 && previousPoints < 10) {
        const threeDaysMs = 3 * 24 * 60 * 60 * 1000;
        try {
          await targetMember.timeout(
            threeDaysMs,
            `10 Puan Kritik Eşiği Aşıldı (${newPoints} Puan) - Otomatik +3 Gün Timeout`
          );
          appliedTimeout = true;
          actionsList.push('10 Puan Kritik Eşiği: Otomatik +3 Gün Zaman Aşımı (Timeout) uygulandı.');
        } catch (err) {
          actionsList.push(`10 Puan Timeout hatası: ${err.message}`);
        }
      }

      // 15+ Puan Eşiği: Uyarı 5 + 1 Hafta @Askıda (1563922256525000895)
      if (newPoints >= 15) {
        const oneWeekMs = 7 * 24 * 60 * 60 * 1000;
        newSuspendedUntil = Date.now() + oneWeekMs;
        appliedSuspended = true;

        if (config.ROLES.SUSPENDED && guild.roles.cache.has(config.ROLES.SUSPENDED)) {
          await targetMember.roles
            .add(
              config.ROLES.SUSPENDED,
              `15+ Puan Eşiği (${newPoints} Puan) - 1 Haftalık Askıda/Karantina`
            )
            .catch(() => {});
        }
        actionsList.push('15+ Puan Eşiği: @Askıda (Jail) rolü tanımlandı (1 Hafta Karantina).');
      }
    }
  }

  // Kullanıcı istatistiklerini kaydet
  database.setUserWarningStats(targetUserId, {
    points: newPoints,
    tier: newTier,
    staffWarnings: newStaffWarnings,
    totalWarnings: newTotalWarnings,
    lastWarnedAt: Date.now(),
    suspendedUntil: newSuspendedUntil,
  });

  const warnId = database.generateWarningId();
  const actionTakenText = actionsList.join(' | ') || 'Uyarı kaydı işlendi.';

  const record = database.saveWarningRecord({
    id: warnId,
    type: warnType,
    userId: targetUserId,
    staffId,
    staffTag,
    ruleCode: rule.code,
    reason: rule.description,
    reasonDisplay: `${rule.code} — ${rule.description}`,
    pointsAdded: rule.points || 0,
    previousPoints,
    newPoints,
    previousTier,
    newTier,
    previousStaffWarnings,
    newStaffWarnings,
    previousSuspendedUntil,
    totalWarnings: newTotalWarnings,
    pointsDisplay,
    expiresAtText,
    actionTaken: actionTakenText,
    memberRolesSnapshot: memberRolesBefore,
    strippedRoles,
    appliedTimeout,
    appliedBan,
    appliedSuspended,
    proofUrl: null,
    source,
    logChannelId: config.CHANNELS.WARNING_LOG,
    logMessageId: null,
    createdAt: Date.now(),
  });

  // Uyarı Log Kanalına Gönder
  const logChannel =
    guild.channels.cache.get(config.CHANNELS.WARNING_LOG) ||
    (await guild.channels.fetch(config.CHANNELS.WARNING_LOG).catch(() => null));

  if (logChannel) {
    const payload = buildWarningLogPayload(guild, record, memberRolesBefore);
    const sentMsg = await logChannel.send(payload).catch(() => null);
    if (sentMsg) {
      database.updateWarningRecord(warnId, { logMessageId: sentMsg.id });
    }
  }

  // Kullanıcıya DM Bildirimi (Banlanmadıysa)
  if (!appliedBan) {
    try {
      const isEn = resolveLang(targetMember) === 'en';
      const pointsDisplayEn =
        rule.type === 'points'
          ? `+${rule.points} Points (Total: ${newPoints})`
          : rule.penaltyLabelEn || pointsDisplay;

      await targetMember.user.send({
        embeds: [
          new EmbedBuilder()
            .setTitle(isEn ? '⚠️ You Received an Official Server Warning!' : '⚠️ Sunucu Uyarısı Aldınız!')
            .setColor(config.COLORS.DANGER)
            .setDescription(
              isEn
                ? `You have received an official warning in **${guild.name}** for a rule violation.\n\n` +
                  `📌 **Warning ID:** \`#${warnId}\`\n` +
                  `📝 **Violated Rule:** ${rule.code} — ${rule.descriptionEn || rule.description}\n` +
                  `🚨 **Penalty / Points:** ${pointsDisplayEn}\n` +
                  `⚡ **Action Taken:** ${actionTakenText}\n` +
                  `📅 **Expiration Date:** ${expiresAtText === 'Kalıcı' ? 'Permanent' : expiresAtText}`
                : `**${guild.name}** sunucusunda kural ihlali nedeniyle resmi uyarı aldınız.\n\n` +
                  `📌 **Uyarı ID:** \`#${warnId}\`\n` +
                  `📝 **İhlal Edilen Madde:** ${rule.code} — ${rule.description}\n` +
                  `🚨 **Ceza / Puan:** ${pointsDisplay}\n` +
                  `⚡ **Uygulanan İşlem:** ${actionTakenText}\n` +
                  `📅 **Bitiş Tarihi:** ${expiresAtText}`
            )
            .setTimestamp(),
        ],
      }).catch(() => {});
    } catch (e) {}
  }

  return {
    success: true,
    warnId,
    record,
    rule,
    actionTakenText,
    newStats: database.getUserWarningStats(targetUserId),
  };
}

/**
 * Uyarıya Kanıt Görseli Ekler (Discord & Web API ortak çekirdek fonksiyon)
 */
async function attachEvidenceToWarning({
  guild,
  warnId,
  evidenceUrl = null,
  fileBuffer = null,
  fileName = null,
  staffUser = null,
  source = 'discord',
}) {
  const record = database.getWarningRecord(warnId);
  if (!record) {
    return { success: false, error: 'Uyarı kaydı bulunamadı!' };
  }

  const safeFileName = fileName || `kanit_${record.id}.png`;
  if (evidenceUrl) {
    record.proofUrl = evidenceUrl;
  }

  // Log mesajı varsa embed'i güncelle (fileBuffer varsa doğrudan Discord'a yükle)
  const logChannel =
    guild.channels.cache.get(config.CHANNELS.WARNING_LOG) ||
    (await guild.channels.fetch(config.CHANNELS.WARNING_LOG).catch(() => null));

  if (logChannel && record.logMessageId) {
    const logMsg = await logChannel.messages.fetch(record.logMessageId).catch(() => null);
    if (logMsg) {
      if (fileBuffer && Buffer.isBuffer(fileBuffer)) {
        record.proofAttachmentName = safeFileName;
        const updatedPayload = buildWarningLogPayload(guild, record, record.memberRolesSnapshot);
        updatedPayload.files = [{ attachment: fileBuffer, name: safeFileName }];
        const edited = await logMsg.edit(updatedPayload).catch(() => null);
        if (edited && edited.embeds[0]?.image?.url) {
          record.proofUrl = edited.embeds[0].image.url;
        }
      } else {
        const updatedPayload = buildWarningLogPayload(guild, record, record.memberRolesSnapshot);
        await logMsg.edit(updatedPayload).catch(() => {});
      }
    }
  }

  database.updateWarningRecord(warnId, {
    proofUrl: record.proofUrl || null,
    proofAttachmentName: record.proofAttachmentName || null,
  });

  return {
    success: true,
    warnId: record.id,
    proofUrl: record.proofUrl,
    record,
  };
}

/**
 * 3A. Adım: Sözlü Uyarı Modal Gönderimi (Discord)
 */
async function handleVerbalWarnModalSubmit(interaction, targetUserId) {
  const auth = await resolveWarningActor(interaction, config.ROLES.WARNING_AUTHORITIES);
  if (!auth.allowed) {
    return interaction.reply({
      content: '❌ Bu işlem için ana sunucuda yetkili rolüne sahip olmalısın.',
      ephemeral: true,
    });
  }

  await interaction.deferReply({ ephemeral: true });

  const mainGuild = auth.mainGuild || resolveMainGuildFromInteraction(interaction);
  const targetMember = mainGuild
    ? await mainGuild.members.fetch(targetUserId).catch(() => null)
    : null;
  if (!targetMember) {
    return interaction.editReply({
      content: '❌ Bu üye ana sunucuda bulunamadı.',
    });
  }

  // Uyarı hiyerarşisi kontrolü (ana sunucu rolleriyle)
  const hierarchy = checkWarningHierarchy(auth.mainMember || interaction.member, targetMember);
  if (!hierarchy.allowed) {
    return interaction.editReply({
      content: `❌ ${hierarchy.message}`,
    });
  }

  const reason = interaction.fields.getTextInputValue('warn_verbal_reason').trim();

  const result = await executeVerbalWarning({
    guild: mainGuild,
    targetMember,
    staffUser: interaction.user,
    staffMember: auth.mainMember || interaction.member,
    reason,
    source: 'discord',
  });

  const disp = targetMember.displayName || targetMember.user?.username || targetUserId;
  const uname = targetMember.user?.username || targetUserId;
  const logUrl = channelUrl(mainGuild.id, config.CHANNELS.WARNING_LOG);

  return interaction.editReply({
    content:
      `✅ <@${targetUserId}> (${disp} (@${uname}) • ${targetUserId}) kullanıcısına **Sözlü Uyarı** (\`#${result.warnId}\`) başarıyla verildi ve ${logUrl} kanalına kaydedildi!\n\n` +
      `📎 **Bu uyarıya kanıt görseli (ekran görüntüsü) eklemek ister misiniz?**`,
    components: [buildProofPromptRow(result.warnId)],
    allowedMentions: { parse: [] },
  });
}

/**
 * 3B. Adım: Resmi Uyarı Modal Gönderimi (Madde Numarası ile) (Discord)
 */
async function handleOfficialWarnModalSubmit(interaction, targetUserId) {
  const auth = await resolveWarningActor(interaction, config.ROLES.WARNING_AUTHORITIES);
  if (!auth.allowed) {
    return interaction.reply({
      content: '❌ Bu işlem için ana sunucuda yetkili rolüne sahip olmalısın.',
      ephemeral: true,
    });
  }

  await interaction.deferReply({ ephemeral: true });

  const mainGuild = auth.mainGuild || resolveMainGuildFromInteraction(interaction);
  const targetMember = mainGuild
    ? await mainGuild.members.fetch(targetUserId).catch(() => null)
    : null;
  if (!targetMember) {
    return interaction.editReply({
      content: '❌ Bu üye ana sunucuda bulunamadı.',
    });
  }

  // Uyarı hiyerarşisi kontrolü (ana sunucu rolleriyle)
  const hierarchy = checkWarningHierarchy(auth.mainMember || interaction.member, targetMember);
  if (!hierarchy.allowed) {
    return interaction.editReply({
      content: `❌ ${hierarchy.message}`,
    });
  }

  const rawCode = interaction.fields.getTextInputValue('warn_rule_code').trim();
  const rule = resolveRuleCode(rawCode);

  if (!rule) {
    return interaction.editReply({
      content:
        `❌ **Geçersiz Madde Numarası (\`${rawCode}\`)!**\n` +
        `Lütfen geçerli bir madde kodu girin:\n` +
        `• **Katılımcı Maddeleri:** \`M1\` - \`M13\`, \`D1\` - \`D3\`\n` +
        `• **Yetkili Maddeleri:** \`Y1\` - \`Y5\`\n` +
        `*(Not: RM1-RM18 maddeleri sistemde bulunmamaktadır).*`,
    });
  }

  const result = await executeOfficialWarning({
    guild: mainGuild,
    targetMember,
    staffUser: interaction.user,
    staffMember: auth.mainMember || interaction.member,
    ruleCode: rawCode,
    source: 'discord',
  });

  if (!result.success) {
    return interaction.editReply({
      content: `❌ ${result.error}`,
    });
  }

  const disp = targetMember.displayName || targetMember.user?.username || targetUserId;
  const uname = targetMember.user?.username || targetUserId;

  return interaction.editReply({
    content:
      `✅ **Uyarı İşlemi Tamamlandı!** (\`#${result.warnId}\`)\n\n` +
      `• **Ceza Alan:** <@${targetUserId}> (${disp} (@${uname}) • ${targetUserId})\n` +
      `• **Madde:** \`${result.rule.code}\` — ${result.rule.description}\n` +
      `• **İşlem:** ${result.actionTakenText}\n\n` +
      `📎 **Kanıt görseli (ekran görüntüsü) yüklemek için aşağıdaki butonu kullanabilirsiniz (30 saniye):**`,
    components: [buildProofPromptRow(result.warnId)],
    allowedMentions: { parse: [] },
  });
}

/**
 * 4. Adım: "[ 📎 Görsel Yükle ]" veya "[ ⏩ Pas Geç ]" Butonları
 */
async function handleProofButton(interaction, action, warnId) {
  const auth = await resolveWarningActor(interaction, config.ROLES.WARNING_AUTHORITIES);
  if (!auth.allowed) {
    return interaction.reply({
      content: '❌ Bu işlem için ana sunucuda yetkili rolüne sahip olmalısın.',
      ephemeral: true,
    });
  }

  const record = database.getWarningRecord(warnId);
  if (!record) {
    return interaction.reply({
      content: '❌ İlgili uyarı kaydı bulunamadı!',
      ephemeral: true,
    });
  }

  if (action === 'skip') {
    return interaction.update({
      content: `✅ **#${record.id}** numaralı uyarı işlemi tamamlandı (Kanıt görseli pas geçildi).`,
      components: [],
    });
  }

  const mainGuild = auth.mainGuild || resolveMainGuildFromInteraction(interaction);
  const logUrl = mainGuild
    ? channelUrl(mainGuild.id, config.CHANNELS.WARNING_LOG)
    : channelUrl(config.GUILD_ID, config.CHANNELS.WARNING_LOG);

  // action === 'upload' -> 30 saniye boyunca bu kanalda yetkilinin atacağı görseli bekle
  await interaction.update({
    content:
      `📸 **Kanıt Görseli Bekleniyor... (30 Saniye)**\n` +
      `Lütfen **30 saniye** içinde bulunduğunuz bu kanala **ekran görüntüsünü (görsel dosyasını veya resim linkini)** gönderin.\n` +
      `*(Gönderdiğiniz mesaj otomatik silinecek ve ${logUrl} kanalındaki uyarı kartına eklenecektir).*`,
    components: [],
  });

  const channel = interaction.channel;
  if (!channel) return;

  const filter = (msg) => {
    if (msg.author.id !== interaction.user.id) return false;
    const hasImageAttachment = msg.attachments.some(
      (att) =>
        (att.contentType && att.contentType.startsWith('image/')) ||
        /\.(png|jpe?g|gif|webp)(\?.*)?$/i.test(att.url)
    );
    const hasImageUrl = /https?:\/\/\S+\.(png|jpe?g|gif|webp)(\?\S*)?/i.test(msg.content);
    return hasImageAttachment || hasImageUrl;
  };

  const collector = channel.createMessageCollector({
    filter,
    max: 1,
    time: 30 * 1000,
  });

  collector.on('collect', async (msg) => {
    try {
      const attachment = msg.attachments.first();
      let imageBuffer = null;
      let fileName = `kanit_${record.id}.png`;
      let directUrl = null;

      if (attachment) {
        directUrl = attachment.url;
        // Mesaj silindiğinde Discord CDN linkinin bozulmaması için görseli belleğe çekip log mesajına ekliyoruz
        try {
          const res = await fetch(attachment.url);
          if (res.ok) {
            const arrayBuf = await res.arrayBuffer();
            imageBuffer = Buffer.from(arrayBuf);
          }
        } catch (e) {}
      } else {
        const urlMatch = msg.content.match(/https?:\/\/\S+\.(png|jpe?g|gif|webp)(\?\S*)?/i);
        if (urlMatch) directUrl = urlMatch[0];
      }

      // Panel kanalını temiz tutmak için yetkilinin attığı geçici görsel mesajını sil
      await msg.delete().catch(() => {});

      const targetGuild = mainGuild || interaction.guild;
      const logChannel = targetGuild
        ? targetGuild.channels.cache.get(config.CHANNELS.WARNING_LOG) ||
          (await targetGuild.channels.fetch(config.CHANNELS.WARNING_LOG).catch(() => null))
        : null;

      if (logChannel && record.logMessageId) {
        const logMsg = await logChannel.messages.fetch(record.logMessageId).catch(() => null);
        if (logMsg) {
          if (imageBuffer) {
            record.proofAttachmentName = fileName;
            record.proofUrl = directUrl;
            const updatedPayload = buildWarningLogPayload(
              targetGuild,
              record,
              record.memberRolesSnapshot
            );
            updatedPayload.files = [{ attachment: imageBuffer, name: fileName }];

            const edited = await logMsg.edit(updatedPayload).catch(() => null);
            if (edited && edited.embeds[0]?.image?.url) {
              record.proofUrl = edited.embeds[0].image.url;
            }
          } else if (directUrl) {
            record.proofUrl = directUrl;
            const updatedPayload = buildWarningLogPayload(
              targetGuild,
              record,
              record.memberRolesSnapshot
            );
            await logMsg.edit(updatedPayload).catch(() => {});
          }
        }
      }

      database.updateWarningRecord(record.id, {
        proofUrl: record.proofUrl,
        proofAttachmentName: record.proofAttachmentName || null,
      });

      await interaction.followUp({
        content: `✅ **Kanıt görseli başarıyla \`#${record.id}\` numaralı uyarı kartına eklendi!**`,
        ephemeral: true,
      }).catch(() => {});
    } catch (err) {
      console.error('[KANIT YÜKLEME HATASI]:', err);
    }
  });

  collector.on('end', async (collected) => {
    if (collected.size === 0) {
      await interaction.followUp({
        content: `⏰ **30 saniyelik kanıt yükleme süresi doldu.** Uyarı kartı görselsiz olarak bırakıldı.`,
        ephemeral: true,
      }).catch(() => {});
    }
  });
}

/**
 * /uyari-iptal Komutu: Verilen uyarıyı, puanları, rolleri, timeout veya banı geri alır
 */
async function handleCancelWarningCommand(interaction, rawWarnId) {
  const auth = await resolveWarningActor(interaction, config.ROLES.WARNING_AUTHORITIES);
  if (!auth.allowed) {
    return interaction.reply({
      content: '❌ Bu işlem için ana sunucuda yetkili rolüne sahip olmalısın.',
      ephemeral: true,
    });
  }

  await interaction.deferReply({ ephemeral: true });

  const mainGuild = auth.mainGuild || resolveMainGuildFromInteraction(interaction);
  if (!mainGuild) {
    return interaction.editReply({
      content: '❌ Ana sunucuya erişilemedi.',
    });
  }

  const record = database.getWarningRecord(rawWarnId);
  if (!record) {
    return interaction.editReply({
      content: `❌ **\`${rawWarnId}\`** koduna sahip bir uyarı kaydı bulunamadı! (Örn: \`A8F2\` veya \`#A8F2\`)`,
    });
  }

  if (record.cancelled) {
    return interaction.editReply({
      content: `⚠️ **\`#${record.id}\`** numaralı uyarı zaten daha önce iptal edilmiş!`,
    });
  }

  const warningRoles = await ensureWarningRoles(mainGuild);
  const userStats = database.getUserWarningStats(record.userId);

  // 1. İstatistikleri Geri Sar
  const restoredPoints = Math.max(0, (userStats.points || 0) - (record.pointsAdded || 0));
  const restoredTier = calculateTierFromPoints(restoredPoints);
  const restoredStaffWarnings =
    record.type === 'staff' && record.newStaffWarnings > record.previousStaffWarnings
      ? Math.max(0, (userStats.staffWarnings || 1) - 1)
      : userStats.staffWarnings || 0;
  const restoredTotal = Math.max(0, (userStats.totalWarnings || 1) - 1);

  database.setUserWarningStats(record.userId, {
    points: restoredPoints,
    tier: restoredTier,
    staffWarnings: restoredStaffWarnings,
    totalWarnings: restoredTotal,
    suspendedUntil: record.appliedSuspended ? record.previousSuspendedUntil || null : userStats.suspendedUntil,
  });

  database.updateWarningRecord(record.id, {
    cancelled: true,
    cancelledBy: interaction.user.id,
    cancelledAt: Date.now(),
  });

  const revertActions = [];

  // 2. Ban Uygulandıysa Banı Kaldır
  if (record.appliedBan) {
    try {
      await mainGuild.members.unban(
        record.userId,
        `Uyarı İptal Edildi (#${record.id}) - Yetkili: ${interaction.user.tag}`
      );
      revertActions.push('Kullanıcının sunucu yasağı (Ban) kaldırıldı.');
    } catch (e) {}
  }

  // 3. Üye Sunucudaysa Rolleri ve Timeout'u Geri Al (ana sunucudan getir)
  const targetMember = await mainGuild.members.fetch(record.userId).catch(() => null);
  if (targetMember) {
    // Timeout kaldır
    if (record.appliedTimeout && targetMember.isCommunicationDisabled()) {
      await targetMember.timeout(null, `Uyarı İptal Edildi (#${record.id})`).catch(() => {});
      revertActions.push('Kullanıcının Timeout (Zaman Aşımı) cezası kaldırıldı.');
    }

    // Askıda rolü verildiyse kaldır
    if (record.appliedSuspended && config.ROLES.SUSPENDED) {
      await targetMember.roles
        .remove(config.ROLES.SUSPENDED, `Uyarı İptal Edildi (#${record.id})`)
        .catch(() => {});
      revertActions.push('@Askıda (Karantina) rolü kaldırıldı.');
    }

    // M9 Yasaklı rolü verildiyse kaldır
    if (record.ruleCode === 'M9' && warningRoles.yasakli) {
      await targetMember.roles
        .remove(warningRoles.yasakli, `Uyarı İptal Edildi (#${record.id})`)
        .catch(() => {});
    }

    // Alınan roller varsa (Y1, 4. Yetkili Uyarısı veya M9) iade et
    if (Array.isArray(record.strippedRoles) && record.strippedRoles.length > 0) {
      const validRestorable = record.strippedRoles.filter((id) =>
        mainGuild.roles.cache.has(id)
      );
      if (validRestorable.length > 0) {
        await targetMember.roles
          .add(validRestorable, `Uyarı İptal Edildi (#${record.id}) - Alınan roller iade edildi`)
          .catch(() => {});
        revertActions.push('Geri alınan tüm roller kullanıcıya iade edildi.');
      }
    }

    // Katılımcı Uyarı kademesi rolünü güncelle
    if (record.type === 'participant') {
      const tierRoleIds = [
        warningRoles.uyari1,
        warningRoles.uyari2,
        warningRoles.uyari3,
        warningRoles.uyari4,
        warningRoles.uyari5,
      ].filter(Boolean);

      const toRemove = targetMember.roles.cache
        .filter((r) => tierRoleIds.includes(r.id))
        .map((r) => r.id);
      if (toRemove.length > 0) {
        await targetMember.roles.remove(toRemove).catch(() => {});
      }

      if (restoredTier > 0 && warningRoles[`uyari${restoredTier}`]) {
        await targetMember.roles.add(warningRoles[`uyari${restoredTier}`]).catch(() => {});
        revertActions.push(`Katılımcı kademesi Uyarı ${restoredTier} (${restoredPoints} Puan) olarak güncellendi.`);
      } else {
        revertActions.push(`Katılımcı uyarı rolleri temizlendi (${restoredPoints} Puan).`);
      }
    }

    // Yetkili Uyarı kademesi rolünü güncelle
    if (record.type === 'staff') {
      const staffWarnRoleIds = [
        warningRoles.yetkiliUyari1,
        warningRoles.yetkiliUyari2,
        warningRoles.yetkiliUyari3,
      ].filter(Boolean);

      const toRemove = targetMember.roles.cache
        .filter((r) => staffWarnRoleIds.includes(r.id))
        .map((r) => r.id);
      if (toRemove.length > 0) {
        await targetMember.roles.remove(toRemove).catch(() => {});
      }

      if (
        restoredStaffWarnings >= 1 &&
        restoredStaffWarnings <= 3 &&
        warningRoles[`yetkiliUyari${restoredStaffWarnings}`]
      ) {
        await targetMember.roles
          .add(warningRoles[`yetkiliUyari${restoredStaffWarnings}`])
          .catch(() => {});
      }
      revertActions.push(`Yetkili uyarı seviyesi ${restoredStaffWarnings} olarak geri alındı.`);
    }
  }

  // 4. Log Kanalındaki Mesajı İptal Edildi Olarak Güncelle (ana sunucuda WARNING_LOG)
  if (record.logMessageId) {
    const logChannel =
      mainGuild.channels.cache.get(config.CHANNELS.WARNING_LOG) ||
      (await mainGuild.channels.fetch(config.CHANNELS.WARNING_LOG).catch(() => null));

    if (logChannel) {
      const logMsg = await logChannel.messages.fetch(record.logMessageId).catch(() => null);
      if (logMsg && logMsg.embeds.length > 0) {
        const oldEmbed = logMsg.embeds[0];
        const cancelledEmbed = EmbedBuilder.from(oldEmbed)
          .setTitle(`↩️ Uyarı İptal Edildi (#${record.id})`)
          .setColor(config.COLORS.SUCCESS)
          .setFooter({
            text: `Uyarı ID: #${record.id} • ${interaction.user.tag} tarafından iptal edildi`,
          });

        const enRow = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId(`btn_warn_log_en_${record.id}`)
            .setLabel('🇬🇧 English')
            .setStyle(ButtonStyle.Secondary)
        );

        await logMsg.edit({ embeds: [cancelledEmbed], components: [enRow] }).catch(() => {});
      }
    }
  }

  return interaction.editReply({
    content:
      `✅ **\`#${record.id}\` Numaralı Uyarı Başarıyla İptal Edildi ve Geri Alındı!**\n\n` +
      `• **Kullanıcı:** <@${record.userId}>\n` +
      `• **Geri Alınan İşlemler:** ${revertActions.join(' ') || 'Sicil kaydı geri alındı.'}`,
  });
}

/**
 * Arka Plan Döngüsü 1: 30 Günlük Otomatik Af Kontrolü (Saat Başı Çalışır)
 * Son uyarısından itibaren 30 gün boyunca hiçbir ceza almayan üyenin puanı ve kademesi 0 yapılır,
 * üzerindeki uyarı rolleri temizlenir. (Loglara ve sicil arşivine dokunulmaz).
 */
async function checkThirtyDayAmnesty(client) {
  try {
    const guild = client.guilds.cache.get(config.GUILD_ID);
    if (!guild) return;

    const warningRoles = database.getWarningRoles();
    const tierRoleIds = [
      warningRoles.uyari1,
      warningRoles.uyari2,
      warningRoles.uyari3,
      warningRoles.uyari4,
      warningRoles.uyari5,
    ].filter(Boolean);

    const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
    const now = Date.now();
    const allStats = database.getAllWarningStats();

    for (const stats of allStats) {
      if ((stats.points > 0 || stats.tier > 0) && stats.lastWarnedAt > 0) {
        if (now - stats.lastWarnedAt >= THIRTY_DAYS_MS) {
          database.setUserWarningStats(stats.userId, {
            points: 0,
            tier: 0,
          });

          const member = await guild.members.fetch(stats.userId).catch(() => null);
          if (member && tierRoleIds.length > 0) {
            const rolesToRemove = member.roles.cache
              .filter((r) => tierRoleIds.includes(r.id))
              .map((r) => r.id);
            if (rolesToRemove.length > 0) {
              await member.roles
                .remove(rolesToRemove, '30 Günlük Otomatik Af: Uyarı puanları ve rolleri sıfırlandı')
                .catch(() => {});
            }
          }
          console.log(`[OTOMATİK AF] ${stats.userId} kullanıcısının 30 günlük süresi doldu, puanları sıfırlandı.`);
        }
      }
    }
  } catch (err) {
    console.error('[OTOMATİK AF HATASI]:', err.message);
  }
}

/**
 * Arka Plan Döngüsü 2: @Askıda (1563922256525000895) 1 Haftalık Süre Kontrolü (Her 30 Dakikada Bir)
 */
async function checkSuspendedExpirations(client) {
  try {
    const guild = client.guilds.cache.get(config.GUILD_ID);
    if (!guild) return;

    const now = Date.now();
    const allStats = database.getAllWarningStats();

    for (const stats of allStats) {
      if (stats.suspendedUntil && now >= stats.suspendedUntil) {
        database.setUserWarningStats(stats.userId, {
          suspendedUntil: null,
        });

        const member = await guild.members.fetch(stats.userId).catch(() => null);
        if (member && config.ROLES.SUSPENDED && member.roles.cache.has(config.ROLES.SUSPENDED)) {
          await member.roles
            .remove(config.ROLES.SUSPENDED, '1 Haftalık @Askıda (Karantina) süresi doldu')
            .catch(() => {});
          console.log(`[ASKIDA SÜRE DOLDU] ${stats.userId} kullanıcısının @Askıda rolü kaldırıldı.`);
        }
      }
    }
  } catch (err) {
    console.error('[ASKIDA KONTROL HATASI]:', err.message);
  }
}

/**
 * Türkçe ceza puanı / yaptırım özetini İngilizceye çevirir
 */
function translatePointsDisplay(pointsDisplay) {
  if (!pointsDisplay) return '0 Points';
  return String(pointsDisplay)
    .replace(/(\+?\d+)\s*Puan\s*\(Toplam:\s*(\d+)\)/gi, '$1 Points (Total: $2)')
    .replace(/0 Puan\s*\(Doğrudan\s*(\d+)\s*Gün Timeout\)/gi, '0 Points (Direct $1-Day Timeout)')
    .replace(/Özel Yaptırım\s*\(Kalıcı Ban\)/gi, 'Special Sanction (Permanent Ban)')
    .replace(/Özel Yaptırım\s*\(Doğrudan Yasaklı\)/gi, 'Special Sanction (Direct Restricted Role)')
    .replace(/Ağır Yetki İhlali\s*\(Y1\)/gi, 'Severe Staff Violation (Y1)')
    .replace(/\+1 Yetkili Uyarı\s*\(Toplam:\s*(\d+\/\d+)\)/gi, '+1 Staff Warning (Total: $1)')
    .replace(/Puan/gi, 'Points')
    .replace(/Toplam/gi, 'Total');
}

/**
 * Türkçe bitiş tarihi metnini İngilizceye çevirir
 */
function translateExpiresAt(expiresAtText) {
  if (!expiresAtText) return 'Permanent';
  return String(expiresAtText)
    .replace(/Sözlü İhtar\s*\(Puansız\)/gi, 'Verbal Warning (0 Points)')
    .replace(/^Kalıcı$/i, 'Permanent');
}

/**
 * Türkçe uygulanan işlem metnini İngilizceye çevirir
 */
async function translateActionTakenText(actionTaken) {
  if (!actionTaken) return 'Warning recorded.';
  let text = String(actionTaken)
    .replace(
      'Sözlü uyarı sicile işlendi (0 Puan, Rolsüz).',
      'Verbal warning recorded in user history (0 Points, No Role).'
    )
    .replace(
      'Ağır yetki ihlali (Y1): Kullanıcının tüm yetki rolleri anında alındı.',
      'Severe staff violation (Y1): All staff roles were immediately removed.'
    )
    .replace(
      '4. Yetkili Uyarısı (Sınır Aşımı): Tüm yetki ve yönetim rolleri geri alındı!',
      '4th Staff Warning (Limit Reached): All staff and management roles were revoked!'
    )
    .replace(/Yetkili Uyarı (\d+) rolü verildi\./gi, 'Staff Warning $1 role assigned.')
    .replace(
      'Kullanıcı sunucudan kalıcı olarak yasaklandı (Permanent Ban).',
      'User was permanently banned from the server.'
    )
    .replace(
      'Kullanıcının tüm rolleri alındı ve @Yasaklı rolü verilerek izole edildi.',
      'All user roles were removed and the @Yasaklı (Restricted) role was assigned.'
    )
    .replace(
      /Puan işletilmeden doğrudan (\d+) Gün Timeout \(Zaman Aşımı\) uygulandı\./gi,
      'Direct $1-Day Timeout applied without adding penalty points.'
    )
    .replace(
      /Ceza puanı işlendi \((\d+) Puan — Kademe 0, henüz uyarı rolü verilmedi\)\./gi,
      'Penalty points recorded ($1 Points — Tier 0, no warning role assigned yet).'
    )
    .replace(/Uyarı (\d+) rolü verildi\./gi, 'Warning $1 role assigned.')
    .replace(
      '10 Puan Kritik Eşiği: Otomatik +3 Gün Zaman Aşımı (Timeout) uygulandı.',
      '10-Point Critical Threshold: Automatic +3 Days Timeout applied.'
    )
    .replace(
      '15+ Puan Eşiği: @Askıda (Jail) rolü tanımlandı (1 Hafta Karantina).',
      '15+ Points Threshold: @Askıda (Quarantine/Jail) role assigned for 1 Week.'
    )
    .replace('Uyarı kaydı işlendi.', 'Warning record processed.');

  // İçinde hâlâ Türkçe hata mesajı veya özel metin kaldıysa çevir
  if (/[ğüşıöçĞÜŞİÖÇ]/.test(text)) {
    text = await translateToEnglish(text);
  }
  return text;
}

/**
 * 1563923439121604720 (WARNING_LOG) Kanalındaki Uyarı Loglarının Altındaki
 * "🇬🇧 English" Butonuna Basıldığında Çevrilmiş Log Kartını Gösterir
 */
async function handleWarningLogEnglishButton(interaction, rawWarnId) {
  await interaction.deferReply({ ephemeral: true });

  const msgEmbed = interaction.message?.embeds?.[0];

  // Uyarı ID'sini buton ID'sinden veya embed içinden çözümle
  let warnId =
    rawWarnId && rawWarnId !== 'auto' && rawWarnId !== 'audit' ? rawWarnId : null;
  if (!warnId && msgEmbed) {
    const footerMatch = (msgEmbed.footer?.text || '').match(/#([A-Z0-9]{4})/i);
    const descMatch = (msgEmbed.description || '').match(/#([A-Z0-9]{4})/i);
    if (footerMatch) warnId = footerMatch[1].toUpperCase();
    else if (descMatch) warnId = descMatch[1].toUpperCase();
  }

  const record = warnId ? database.getWarningRecord(warnId) : null;

  // 1. Durum: Veritabanında uyarı kaydı mevcutsa (Tam yapılandırılmış İngilizce kart)
  if (record && rawWarnId !== 'audit' && !(msgEmbed?.title || '').includes('Web Paneli Denetim Logu')) {
    let embedColor = config.COLORS.DANGER;
    if (record.cancelled) {
      embedColor = config.COLORS.SUCCESS;
    } else if (record.type === 'verbal') {
      embedColor = config.COLORS.WARNING_ORANGE;
    } else if (record.type === 'staff') {
      embedColor = config.COLORS.DARK_RED;
    }

    const liveImageUrl = msgEmbed?.image?.url || record.proofUrl || null;
    const proofFieldTextEn = liveImageUrl
      ? `[View Image](${liveImageUrl})`
      : 'Not attached';

    let reasonEn = '';
    if (record.type === 'verbal') {
      const trReason = await translateToEnglish(record.reason);
      reasonEn = `🗣️ Verbal Warning — ${trReason}`;
    } else if (record.ruleCode && RULES[record.ruleCode]) {
      const rule = RULES[record.ruleCode];
      reasonEn = `${rule.code} — ${rule.descriptionEn || (await translateToEnglish(rule.description))}`;
    } else {
      reasonEn = await translateToEnglish(record.reasonDisplay || record.reason || 'Rule violation');
    }

    const pointsDisplayEn = translatePointsDisplay(record.pointsDisplay);
    const expiresAtEn = translateExpiresAt(record.expiresAtText);
    const actionTakenEn = await translateActionTakenText(record.actionTaken);
    const rolesTextEn =
      !record.memberRolesSnapshot || record.memberRolesSnapshot === '`Rol bulunmuyor`'
        ? '`No roles`'
        : record.memberRolesSnapshot;

    const descriptionEn =
      `👤 **Parties**\n` +
      `**Penalized Member:** <@${record.userId}>\n` +
      `**Staff Member:** <@${record.staffId}>\n\n` +
      `${LINE_DIVIDER}\n\n` +
      `📌 **Record Summary**\n` +
      `**Warning ID:** \`#${record.id}\`\n` +
      `**Staff Member:** <@${record.staffId}>\n` +
      `**Penalized Member:** <@${record.userId}>\n` +
      `**Expiration Date:** ${expiresAtEn}\n` +
      `**Total Warnings:** ${record.totalWarnings}\n\n` +
      `${LINE_DIVIDER}\n\n` +
      `🚨 **Warning Points / Penalty:**\n` +
      `${pointsDisplayEn}\n\n` +
      `${LINE_DIVIDER}\n\n` +
      `📝 **Warning Reason:**\n` +
      `${reasonEn}\n\n` +
      `${LINE_DIVIDER}\n\n` +
      `🏷️ **Roles:**\n` +
      `${rolesTextEn}\n\n` +
      `${LINE_DIVIDER}\n\n` +
      `📎 **Evidence**\n` +
      `**Visual Proof:** ${proofFieldTextEn}\n\n` +
      `\`\`\`\n⚡ Action Taken\n${actionTakenEn}\n\`\`\``;

    const enEmbed = new EmbedBuilder()
      .setTitle(
        record.cancelled
          ? `↩️ Warning Cancelled (#${record.id}) (EN)`
          : '⚠️ Server Warning Issued! (EN)'
      )
      .setColor(embedColor)
      .setDescription(descriptionEn)
      .setFooter({
        text: record.cancelled
          ? `Warning ID: #${record.id} • Cancelled • © ${new Date().getFullYear()} Piyade Team`
          : `Warning ID: #${record.id} • © ${new Date().getFullYear()} Piyade Team (English)`,
      })
      .setTimestamp(record.createdAt || Date.now());

    if (msgEmbed?.thumbnail?.url) {
      enEmbed.setThumbnail(msgEmbed.thumbnail.url);
    } else if (interaction.guild && interaction.guild.iconURL()) {
      enEmbed.setThumbnail(interaction.guild.iconURL({ size: 256 }));
    }

    if (liveImageUrl) {
      enEmbed.setImage(liveImageUrl);
    }

    return interaction.editReply({ embeds: [enEmbed] });
  }

  // 2. Durum: Eski uyarı mesajları veya Web Paneli Denetim Logu için doğrudan Embed çevirisi
  if (!msgEmbed) {
    return interaction.editReply({
      content: '❌ Warning log details could not be found.',
    });
  }

  let rawDesc = msgEmbed.description || '';

  // Bilinen başlık ve etiketleri çevir, serbest metin kısımlarını da Google Translate ile çevir
  const reasonBlockMatch = rawDesc.match(/📝 \*\*Uyarı Sebebi:\*\*\n([\s\S]*?)\n\n───/);
  let translatedReasonBlock = null;
  if (reasonBlockMatch && reasonBlockMatch[1]) {
    const rawReasonLine = reasonBlockMatch[1].trim();
    const codeMatch = rawReasonLine.match(/^([MDY]\d{1,2})\s*—\s*/i);
    if (codeMatch && RULES[codeMatch[1].toUpperCase()]?.descriptionEn) {
      const ruleObj = RULES[codeMatch[1].toUpperCase()];
      translatedReasonBlock = `${ruleObj.code} — ${ruleObj.descriptionEn}`;
    } else {
      translatedReasonBlock = await translateToEnglish(
        rawReasonLine.replace('🗣️ Sözlü İhtar —', '🗣️ Verbal Warning —')
      );
    }
  }

  const actionBlockMatch = rawDesc.match(/\`\`\`\n⚡ Uygulanan İşlem\n([\s\S]*?)\n\`\`\`/);
  let translatedActionBlock = null;
  if (actionBlockMatch && actionBlockMatch[1]) {
    translatedActionBlock = await translateActionTakenText(actionBlockMatch[1].trim());
  }

  if (translatedReasonBlock) {
    rawDesc = rawDesc.replace(
      /📝 \*\*Uyarı Sebebi:\*\*\n[\s\S]*?\n\n───/,
      `📝 **Warning Reason:**\n${translatedReasonBlock}\n\n───`
    );
  }
  if (translatedActionBlock) {
    rawDesc = rawDesc.replace(
      /\`\`\`\n⚡ Uygulanan İşlem\n[\s\S]*?\n\`\`\`/,
      `\`\`\`\n⚡ Action Taken\n${translatedActionBlock}\n\`\`\``
    );
  }

  let translatedDesc = rawDesc
    .replace('👤 **Taraflar**', '👤 **Parties**')
    .replace(/\*\*Ceza Yiyen Kişi:\*\*/g, '**Penalized Member:**')
    .replace(/\*\*Yetkili:\*\*/g, '**Staff Member:**')
    .replace('📌 **Kayıt Özet**', '📌 **Record Summary**')
    .replace('**Uyarı ID:**', '**Warning ID:**')
    .replace('**Uyarı Bitiş Tarihi:**', '**Expiration Date:**')
    .replace('Sözlü İhtar (Puansız)', 'Verbal Warning (0 Points)')
    .replace(/\*\*Uyarı Bitiş Tarihi:\*\* Kalıcı/g, '**Expiration Date:** Permanent')
    .replace('**Toplam Uyarı:**', '**Total Warnings:**')
    .replace('🚨 **Verilen Uyarı Puanı:**', '🚨 **Warning Points / Penalty:**')
    .replace(/(\+?\d+)\s*Puan\s*\(Toplam:\s*(\d+)\)/gi, '$1 Points (Total: $2)')
    .replace(/0 Puan\s*\(Doğrudan\s*(\d+)\s*Gün Timeout\)/gi, '0 Points (Direct $1-Day Timeout)')
    .replace('Özel Yaptırım (Kalıcı Ban)', 'Special Sanction (Permanent Ban)')
    .replace('Özel Yaptırım (Doğrudan Yasaklı)', 'Special Sanction (Direct Restricted Role)')
    .replace('Ağır Yetki İhlali (Y1)', 'Severe Staff Violation (Y1)')
    .replace(/\+1 Yetkili Uyarı\s*\(Toplam:\s*(\d+\/\d+)\)/gi, '+1 Staff Warning (Total: $1)')
    .replace('📝 **Uyarı Sebebi:**', '📝 **Warning Reason:**')
    .replace('🏷️ **Rolleri:**', '🏷️ **Roles:**')
    .replace('`Rol bulunmuyor`', '`No roles`')
    .replace('📎 **Kanıt**', '📎 **Evidence**')
    .replace('**Görsel Kanıtı:**', '**Visual Proof:**')
    .replace('[Görseli Görüntüle]', '[View Image]')
    .replace('Eklenmedi', 'Not attached')
    .replace(
      'Web yönetim paneli üzerinden yeni bir idari işlem gerçekleştirildi.',
      'A new administrative action was performed via the Web Management Panel.'
    )
    .replace('• **İşlemi Yapan Yetkili:**', '• **Staff Member:**')
    .replace('• **Hedef Kullanıcı:**', '• **Target Member:**')
    .replace('• **Yapılan İşlem:**', '• **Action:**')
    .replace('• **Zaman:**', '• **Timestamp:**')
    .replace('>>> **Detaylar:**', '>>> **Details:**');

  if ((msgEmbed.title || '').includes('Web Paneli Denetim Logu')) {
    translatedDesc = await translateToEnglish(translatedDesc);
  }

  const oldTitle = msgEmbed.title || '⚠️ Uyarı Var!!!';
  let newTitle = '⚠️ Server Warning Issued! (EN)';
  if (oldTitle.includes('İptal Edildi')) {
    newTitle = oldTitle.replace('Uyarı İptal Edildi', 'Warning Cancelled') + ' (EN)';
  } else if (oldTitle.includes('Web Paneli Denetim Logu')) {
    newTitle = '🌐 Web Panel Audit Log (EN)';
  }

  const fallbackEmbed = new EmbedBuilder()
    .setTitle(newTitle)
    .setColor(msgEmbed.color || config.COLORS.DANGER)
    .setDescription(translatedDesc)
    .setFooter({
      text: (msgEmbed.footer?.text || 'Piyade Team | Warning System')
        .replace('Uyarı ID:', 'Warning ID:')
        .replace('tarafından iptal edildi', 'cancelled by staff'),
    });

  if (msgEmbed.thumbnail?.url) {
    fallbackEmbed.setThumbnail(msgEmbed.thumbnail.url);
  }
  if (msgEmbed.image?.url) {
    fallbackEmbed.setImage(msgEmbed.image.url);
  }

  return interaction.editReply({ embeds: [fallbackEmbed] });
}

/**
 * Uyarı panelini yönetim sunucusundaki WARNING_PANEL kanalında tek kopya olacak şekilde kurar veya günceller.
 * Mevcut panel mesajını düzenler; ikinci kopya açmaz. Kanal yoksa hata fırlatmaz (saatte 1 uyarı).
 */
async function upsertWarningPanelMessage(client, mainGuild) {
  const guild = mainGuild || getMainGuild(client, config.GUILD_ID);
  if (guild) {
    await ensureWarningRoles(guild).catch(() => {});
  }

  const channel = await getStaffChannel(client, config, 'WARNING_PANEL');
  if (!channel) {
    if (Date.now() - lastMissingWarningPanelWarnAt >= STAFF_CH_WARN_INTERVAL_MS) {
      lastMissingWarningPanelWarnAt = Date.now();
      console.warn(
        `[UYARI PANELİ UYARI] Yönetim sunucusundaki Uyarı Paneli kanalı (${config.STAFF_CHANNELS?.WARNING_PANEL || 'tanımsız'}) bulunamadı veya erişilemiyor.`
      );
    }
    return { ok: false, reason: 'CHANNEL_MISSING', channel: null, message: null };
  }

  const payload = createWarningPanel();
  const botId = client?.user?.id || guild?.client?.user?.id;

  try {
    const messages = await channel.messages.fetch({ limit: 25 }).catch(() => null);
    if (messages) {
      const existingPanel = messages.find(
        (m) =>
          (!botId || m.author?.id === botId) &&
          m.embeds?.length > 0 &&
          m.embeds[0].title &&
          m.embeds[0].title.includes('Sunucu Uyarı Paneli')
      );

      if (existingPanel) {
        await existingPanel.edit(payload);
        return { ok: true, action: 'updated', channel, message: existingPanel };
      }
    }

    const sent = await channel.send(payload);
    console.log(`[UYARI PANELİ] Uyarı paneli ${channel.id} kanalına otomatik kuruldu.`);
    return { ok: true, action: 'created', channel, message: sent };
  } catch (err) {
    console.error('[UYARI PANELİ OTOMATİK KURULUM HATASI]:', err.message);
    return { ok: false, reason: 'SEND_ERROR', error: err, channel, message: null };
  }
}

/**
 * Sunucu açılışında WARNING_PANEL kanalında uyarı paneli yoksa otomatik kurar veya günceller,
 * ayrıca 1563923439121604720 (WARNING_LOG) kanalındaki mevcut uyarı loglarına "🇬🇧 English" butonunu ekler.
 */
async function ensureWarningPanelMessage(guild) {
  if (!guild) return;

  // 1. Uyarı Log Kanalındaki (1563923439121604720, ana sunucu) mevcut log mesajlarına "🇬🇧 English" butonu ekle
  const logChannel =
    guild.channels.cache.get(config.CHANNELS.WARNING_LOG) ||
    (await guild.channels.fetch(config.CHANNELS.WARNING_LOG).catch(() => null));

  if (logChannel) {
    try {
      const logMessages = await logChannel.messages.fetch({ limit: 35 }).catch(() => null);
      if (logMessages) {
        for (const msg of logMessages.values()) {
          if (
            msg.author.id === guild.client.user.id &&
            msg.embeds.length > 0 &&
            (!msg.components || msg.components.length === 0)
          ) {
            const emb = msg.embeds[0];
            const footerMatch = (emb.footer?.text || '').match(/#([A-Z0-9]{4})/i);
            const descMatch = (emb.description || '').match(/#([A-Z0-9]{4})/i);
            const warnCode = footerMatch
              ? footerMatch[1].toUpperCase()
              : descMatch
                ? descMatch[1].toUpperCase()
                : (emb.title || '').includes('Web Paneli')
                  ? 'audit'
                  : 'auto';

            const row = new ActionRowBuilder().addComponents(
              new ButtonBuilder()
                .setCustomId(`btn_warn_log_en_${warnCode}`)
                .setLabel('🇬🇧 English')
                .setStyle(ButtonStyle.Secondary)
            );
            await msg.edit({ components: [row] }).catch(() => {});
          }
        }
      }
    } catch (e) {}
  }

  // 2. Yönetim sunucusundaki WARNING_PANEL kanalını kontrol et ve güncelle (tek kopya)
  const res = await upsertWarningPanelMessage(guild.client, guild);
  return res.message || null;
}

module.exports = {
  RULES,
  isDeveloper,
  hasWarningAuthority,
  checkWarningHierarchy,
  executeVerbalWarning,
  executeOfficialWarning,
  attachEvidenceToWarning,
  ensureWarningRoles,
  createWarningPanel,
  upsertWarningPanelMessage,
  ensureWarningPanelMessage,
  handleWarningButton,
  handleWarningFindButton,
  handleWarningFindModalSubmit,
  handleWarningOpenButton,
  handleWarningPickSelect,
  handleWarningUserSelected,
  handleVerbalWarnModalSubmit,
  handleOfficialWarnModalSubmit,
  handleProofButton,
  handleCancelWarningCommand,
  handleWarningLogEnglishButton,
  checkThirtyDayAmnesty,
  checkSuspendedExpirations,
};
