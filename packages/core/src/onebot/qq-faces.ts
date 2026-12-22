interface FaceEntry {
  readonly id: string;
  readonly name: string;
  readonly aliases?: readonly string[];
}

const FACE_ENTRIES: readonly FaceEntry[] = [
  { id: '0', name: '惊讶', aliases: ['震惊', '惊呆'] },
  { id: '1', name: '撇嘴', aliases: ['委屈'] },
  { id: '2', name: '色', aliases: ['花痴', '喜欢'] },
  { id: '3', name: '发呆', aliases: ['愣住'] },
  { id: '4', name: '得意', aliases: ['傲娇'] },
  { id: '5', name: '流泪', aliases: ['大哭', '哭'] },
  { id: '6', name: '害羞', aliases: ['脸红'] },
  { id: '7', name: '闭嘴', aliases: ['不说话'] },
  { id: '8', name: '睡', aliases: ['睡觉', '困'] },
  { id: '9', name: '大哭', aliases: ['痛哭'] },
  { id: '10', name: '尴尬', aliases: ['汗'] },
  { id: '11', name: '发怒', aliases: ['生气', '怒'] },
  { id: '12', name: '调皮', aliases: ['吐舌'] },
  { id: '13', name: '呲牙', aliases: ['露齿笑', '开心'] },
  { id: '14', name: '微笑', aliases: ['笑', '呵呵'] },
  { id: '15', name: '难过', aliases: ['伤心'] },
  { id: '16', name: '酷', aliases: ['墨镜'] },
  { id: '18', name: '抓狂', aliases: ['崩溃'] },
  { id: '19', name: '吐', aliases: ['呕吐'] },
  { id: '20', name: '偷笑', aliases: ['坏笑', '捂嘴笑'] },
  { id: '21', name: '可爱', aliases: ['卖萌'] },
  { id: '22', name: '白眼', aliases: ['翻白眼'] },
  { id: '23', name: '傲慢', aliases: ['不屑'] },
  { id: '24', name: '饥饿', aliases: ['饿了'] },
  { id: '25', name: '困', aliases: ['打哈欠'] },
  { id: '26', name: '惊恐', aliases: ['害怕'] },
  { id: '27', name: '流汗', aliases: ['擦汗'] },
  { id: '28', name: '憨笑', aliases: ['傻笑'] },
  { id: '29', name: '悠闲', aliases: ['大兵'] },
  { id: '30', name: '奋斗', aliases: ['加油'] },
  { id: '31', name: '咒骂', aliases: ['骂人'] },
  { id: '32', name: '疑问', aliases: ['问号', '疑惑'] },
  { id: '33', name: '嘘', aliases: ['安静'] },
  { id: '34', name: '晕', aliases: ['头晕'] },
  { id: '35', name: '折磨', aliases: ['生无可恋'] },
  { id: '36', name: '衰', aliases: ['倒霉'] },
  { id: '37', name: '骷髅', aliases: ['死'] },
  { id: '38', name: '敲打', aliases: ['敲头'] },
  { id: '39', name: '再见', aliases: ['拜拜'] },
  { id: '41', name: '发抖', aliases: ['冷'] },
  { id: '42', name: '爱情', aliases: ['爱你'] },
  { id: '43', name: '跳跳', aliases: ['蹦'] },
  { id: '46', name: '猪头', aliases: ['猪'] },
  { id: '49', name: '拥抱', aliases: ['抱抱'] },
  { id: '53', name: '蛋糕', aliases: ['生日'] },
  { id: '54', name: '闪电' },
  { id: '55', name: '炸弹' },
  { id: '56', name: '刀', aliases: ['菜刀'] },
  { id: '57', name: '足球' },
  { id: '59', name: '便便', aliases: ['屎'] },
  { id: '60', name: '咖啡' },
  { id: '61', name: '饭', aliases: ['米饭'] },
  { id: '63', name: '玫瑰', aliases: ['花'] },
  { id: '64', name: '凋谢', aliases: ['枯萎'] },
  { id: '66', name: '爱心', aliases: ['心', '红心'] },
  { id: '67', name: '心碎' },
  { id: '69', name: '礼物' },
  { id: '74', name: '太阳', aliases: ['晴天'] },
  { id: '75', name: '月亮', aliases: ['晚安'] },
  { id: '76', name: '赞', aliases: ['点赞', '大拇指', '强'] },
  { id: '77', name: '踩', aliases: ['弱', '倒赞'] },
  { id: '78', name: '握手' },
  { id: '79', name: '胜利', aliases: ['耶', '剪刀手'] },
  { id: '85', name: '飞吻' },
  { id: '86', name: '怄火', aliases: ['气死'] },
  { id: '89', name: '西瓜' },
  { id: '96', name: '冷汗' },
  { id: '97', name: '擦汗' },
  { id: '98', name: '抠鼻' },
  { id: '99', name: '鼓掌', aliases: ['啪啪啪'] },
  { id: '100', name: '糗大了' },
  { id: '101', name: '坏笑' },
  { id: '102', name: '左哼哼' },
  { id: '103', name: '右哼哼' },
  { id: '104', name: '哈欠' },
  { id: '105', name: '鄙视' },
  { id: '106', name: '委屈', aliases: ['可怜'] },
  { id: '107', name: '快哭了' },
  { id: '108', name: '阴险', aliases: ['奸笑'] },
  { id: '109', name: '亲亲', aliases: ['么么哒'] },
  { id: '110', name: '吓', aliases: ['惊吓'] },
  { id: '111', name: '可怜' },
  { id: '112', name: '菜刀' },
  { id: '113', name: '啤酒' },
  { id: '114', name: '篮球' },
  { id: '115', name: '乒乓' },
  { id: '116', name: '示爱', aliases: ['嘴唇'] },
  { id: '117', name: '瓢虫' },
  { id: '118', name: '抱拳', aliases: ['拱手', '谢谢'] },
  { id: '119', name: '勾引' },
  { id: '120', name: '拳头', aliases: ['打人'] },
  { id: '121', name: '差劲' },
  { id: '122', name: '爱你', aliases: ['手势爱你'] },
  { id: '123', name: 'NO', aliases: ['不行', '拒绝'] },
  { id: '124', name: 'OK', aliases: ['好', '可以'] },
  { id: '125', name: '转圈' },
  { id: '126', name: '磕头' },
  { id: '127', name: '回头' },
  { id: '128', name: '跳绳' },
  { id: '129', name: '挥手' },
  { id: '130', name: '激动' },
  { id: '131', name: '街舞' },
  { id: '132', name: '献吻' },
  { id: '133', name: '左太极' },
  { id: '134', name: '右太极' },
  { id: '136', name: '双喜' },
  { id: '137', name: '鞭炮' },
  { id: '138', name: '灯笼' },
  { id: '140', name: 'K歌' },
  { id: '144', name: '喝彩' },
  { id: '145', name: '祈祷', aliases: ['保佑'] },
  { id: '146', name: '爆筋' },
  { id: '147', name: '棒棒糖' },
  { id: '148', name: '喝奶' },
  { id: '151', name: '飞机' },
  { id: '158', name: '钞票', aliases: ['钱'] },
  { id: '168', name: '药', aliases: ['吃药'] },
  { id: '169', name: '手枪' },
  { id: '171', name: '茶' },
  { id: '172', name: '眨眼睛', aliases: ['wink'] },
  { id: '173', name: '泪奔', aliases: ['哭奔'] },
  { id: '174', name: '无奈', aliases: ['摊手'] },
  { id: '175', name: '卖萌' },
  { id: '176', name: '小纠结' },
  { id: '177', name: '喷血' },
  { id: '178', name: '斜眼笑', aliases: ['滑稽', '懂的都懂'] },
  { id: '179', name: 'doge', aliases: ['狗头', '柴犬'] },
  { id: '180', name: '惊喜' },
  { id: '181', name: '骚扰' },
  { id: '182', name: '笑哭', aliases: ['笑出眼泪'] },
  { id: '183', name: '我最美' },
  { id: '185', name: '羊驼', aliases: ['草泥马'] },
  { id: '187', name: '幽灵' },
  { id: '188', name: '蛋', aliases: ['鸡蛋'] },
  { id: '190', name: '菊花' },
  { id: '192', name: '红包' },
  { id: '212', name: '托腮' },
  { id: '262', name: '脑阔疼', aliases: ['头疼'] },
  { id: '263', name: '沧桑' },
  { id: '264', name: '捂脸', aliases: ['没眼看'] },
  { id: '265', name: '辣眼睛' },
  { id: '266', name: '哦哟' },
  { id: '267', name: '头秃' },
  { id: '268', name: '问号脸', aliases: ['黑人问号'] },
  { id: '269', name: '暗中观察' },
  { id: '270', name: 'emm' },
  { id: '271', name: '吃瓜' },
  { id: '272', name: '呵呵哒' },
  { id: '273', name: '我酸了', aliases: ['柠檬'] },
  { id: '274', name: '太南了', aliases: ['太难了'] },
  { id: '276', name: '辣椒酱' },
  { id: '277', name: '汪汪', aliases: ['小狗'] },
  { id: '278', name: '汗', aliases: ['无语'] },
  { id: '279', name: '打脸' },
  { id: '280', name: '击掌' },
  { id: '281', name: '无眼笑' },
  { id: '282', name: '敬礼', aliases: ['salute'] },
  { id: '283', name: '狂笑' },
  { id: '284', name: '面无表情', aliases: ['呆'] },
  { id: '285', name: '摸鱼' },
  { id: '286', name: '魔鬼笑' },
  { id: '287', name: '哦' },
  { id: '289', name: '睁眼' },
  { id: '293', name: '摸锦鲤', aliases: ['锦鲤'] },
  { id: '294', name: '期待' },
  { id: '295', name: '拿到红包' },
  { id: '297', name: '拜谢' },
  { id: '298', name: '元宝' },
  { id: '299', name: '牛啊' },
  { id: '300', name: '胖三斤' },
  { id: '305', name: '右亲亲' },
  { id: '306', name: '牛气冲天' },
  { id: '307', name: '喵喵', aliases: ['猫猫'] },
  { id: '311', name: '打call', aliases: ['应援'] },
  { id: '312', name: '变形' },
  { id: '314', name: '仔细分析', aliases: ['推眼镜'] },
  { id: '317', name: '菜汪' },
  { id: '318', name: '崇拜' },
  { id: '319', name: '比心' },
  { id: '320', name: '庆祝', aliases: ['撒花'] },
  { id: '323', name: '嫌弃' },
  { id: '324', name: '吃糖' },
  { id: '325', name: '惊吓' },
  { id: '326', name: '生气' },
  { id: '332', name: '举牌牌' },
  { id: '336', name: '豹富', aliases: ['暴富'] },
  { id: '337', name: '花朵脸' },
  { id: '338', name: '我想开了' },
  { id: '339', name: '舔屏' },
  { id: '341', name: '打招呼' },
  { id: '342', name: '酸Q' },
  { id: '344', name: '大怨种', aliases: ['怨种'] },
  { id: '346', name: '你真棒棒' },
  { id: '347', name: '大聪明' },
  { id: '350', name: '贴贴' },
  { id: '351', name: '敲敲' },
  { id: '352', name: '咦' },
  { id: '353', name: '拜托' },
  { id: '355', name: '耶' },
  { id: '356', name: '666', aliases: ['牛'] },
  { id: '357', name: '裂开' },
  { id: '360', name: '那我呢' },
  { id: '392', name: '龙年大吉' },
  { id: '393', name: '新年快乐' },
  { id: '395', name: '锦鲤附体' },
  { id: '397', name: '烟花' },
];

const ID_TO_NAME = new Map<string, string>();
const NAME_TO_ID = new Map<string, string>();

function normalizeFaceLookup(input: string): string {
  return input
    .trim()
    .replace(/^\[表情[:：]\s*/u, '')
    .replace(/^\[|\]$/gu, '')
    .replace(/^\//u, '')
    .trim()
    .toLowerCase();
}

for (const entry of FACE_ENTRIES) {
  ID_TO_NAME.set(entry.id, entry.name);
  const canonicalKey = normalizeFaceLookup(entry.name);
  if (!NAME_TO_ID.has(canonicalKey)) {
    NAME_TO_ID.set(canonicalKey, entry.id);
  }
  if (entry.aliases) {
    for (const alias of entry.aliases) {
      const aliasKey = normalizeFaceLookup(alias);
      if (aliasKey && !NAME_TO_ID.has(aliasKey)) {
        NAME_TO_ID.set(aliasKey, entry.id);
      }
    }
  }
}

export function faceIdToName(id: string | number): string {
  const key = String(id).trim();
  return ID_TO_NAME.get(key) ?? `表情#${key}`;
}

export function faceNameToId(name: string): string | undefined {
  const normalized = normalizeFaceLookup(name);
  if (!normalized) return undefined;
  return NAME_TO_ID.get(normalized);
}

// ㊗ is a Unicode reaction, not a QQ face segment such as 庆祝 (320).
export function reactionNameToId(name: string): string | undefined {
  const key = normalizeFaceLookup(name);
  if (['祝', '祝字', '祝(猪)', '祝（猪）', '㊗', '㊗️'].includes(key)) return String('㊗'.codePointAt(0));
  return faceNameToId(name);
}

export function replaceFaceIdsInText(text: string): string {
  return text.replace(/\[表情:(\d+)\]/gu, (_, id: string) => `[表情:${faceIdToName(id)}]`);
}

export function listKnownFaces(
  query = '',
  limit = 60,
): Array<{ readonly name: string; readonly aliases?: readonly string[] }> {
  const term = query.trim().toLowerCase();
  const maxItems = Math.max(1, Math.min(250, Math.trunc(limit)));
  const out: Array<{ readonly name: string; readonly aliases?: readonly string[] }> = [];

  for (const entry of FACE_ENTRIES) {
    if (term) {
      const matchName = entry.name.toLowerCase().includes(term);
      const matchAlias = entry.aliases?.some(alias => alias.toLowerCase().includes(term)) ?? false;
      if (!matchName && !matchAlias) continue;
    }
    out.push({
      name: entry.name,
      ...(entry.aliases && entry.aliases.length > 0 ? { aliases: entry.aliases } : {}),
    });
    if (out.length >= maxItems) break;
  }

  return out;
}
