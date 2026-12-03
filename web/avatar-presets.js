const names = [
  '番茄豁牙', '瞌睡梨', '独眼毛栗', '鼓腮黄', '啵啵冻', '炉肚子', '奶团蝠', '提灯鱼',
  '花顶石', '莓莓卷角', '壳里亮', '珊瑚腮腮', '蓝毛拖把', '嘟嘴茶壶', '害羞银甲', '月耳兽',
  '冰冠獠牙', '珍珠蜗牛', '枫籽忍者', '红钳大力士', '气鼓鼓雷云', '琴键笑笑', '章鱼团子', '火龙果大王',
  '瞌睡闹钟', '紫伞菇', '荷叶相扑蛙', '薄荷臼齿', '星环滚滚', '针包刺猬', '泡泡海绵', '月眼绒蛾',
  '磁力豆', '螺角鲸', '扇贝珠珠', '拉链嘴', '拳套袋袋', '梅子饭团', '毛线咕噜', '拨号叮铃',
  '铜盔潜潜', '莲蓬宝', '紫甲小鲎', '礼帽企鹅', '晶洞肚肚', '风车转转', '云纹梦貘', '瓢虫斗篷',
  '变色卷尾', '爆米花头', '斗篷蝠鲼', '粉沙漏', '浪花虎鲸', '手风琴仔', '蒲公英绒球', '镜头眼',
  '粉甲穿山', '豌豆包', '独眼船长', '镜面舞球', '紫伞嘟嘟', '熔岩脸', '大嘴翠鸟', '流苏抱枕',
  '三眼骰子', '水滴鼻象', '双面戏偶', '卷胡子海象', '薄荷眉浣熊', '泡泡药锅', '爱心海豹', '松果团',
  '滚筒咕噜', '粉羽大嘴', '奶花仔', '琴弦圆圆', '圆镜雪鸮', '护目镜酸瓜', '星鼻鼹鼠', '枫叶脸',
  '方嘴鳄', '胡须乌贼', '拇指手套', '蓝墨瓶', '雪角羊', '柿饼脸', '蓝球瞪瞪', '水壶鲸',
  '三屏孔雀', '铲鼻包', '捕蝇大嘴', '顶球海豹', '莓酱吐司', '翘尾臭鼬', '折纸灯笼', '方角犀',
];

export const avatarPresets = names.map((name, index) => ({
  name,
  path: 'avatars/monster-' + String(index + 1).padStart(2, '0') + '.png',
}));

export const avatarBackgrounds = [
  {id:'tide', name:'海盐薄荷', colors:['#a4ecde','#8db8f2']},
  {id:'iris', name:'鸢尾紫', colors:['#c5dafe','#ad96ed']},
  {id:'peach', name:'蜜桃粉', colors:['#ffd1ac','#e5a0db']},
  {id:'sky', name:'晴空蓝', colors:['#a5eaff','#829cec']},
  {id:'meadow', name:'青草绿', colors:['#dcf3b6','#83d8be']},
  {id:'berry', name:'莓果红', colors:['#ffa8ba','#ca99ed']},
];

export function avatarBackgroundStyle(value) {
  const background = avatarBackground(value);
  if (background.startsWith('#')) return background;
  const preset = avatarBackgrounds.find(item => item.id === background);
  return preset ? 'linear-gradient(135deg,' + preset.colors.join(',') + ')' : '';
}

// Familiar platform colors are optional visual cues, never platform bindings.
export const avatarBackgroundPresets = [
  { name: '微信绿', color: '#07c160' },
  { name: '飞书蓝', color: '#3370ff' },
  { name: '小红书红', color: '#ff2442' },
  { name: '淘宝橙', color: '#ff5000' },
  { name: '美团黄', color: '#ffc300' },
  { name: 'B站粉', color: '#fb7299' },
  { name: 'Telegram 天蓝', color: '#26a5e4' },
  { name: 'Discord 蓝紫', color: '#5865f2' },
  { name: 'Slack 深紫', color: '#4a154b' },
  { name: 'GitHub 墨黑', color: '#24292f' },
  { name: 'Amazon 金橙', color: '#ff9900' },
  { name: 'Shopify 草绿', color: '#95bf47' },
];

export function avatarBackground(value) {
  if (typeof value === 'string' && value.length === 7 && /^#[a-f\d]{6}$/i.test(value)) return value.toLowerCase();
  return avatarBackgrounds.some(item => item.id === value) ? value : '';
}

export function setAvatarBackground(node, value) {
  const background = avatarBackground(value);
  if (!background) {
    delete node.dataset.avatarBackground;
    node.style.removeProperty('--avatar-bg');
    node.style.removeProperty('--avatar-ink');
    return;
  }
  const colors = avatarBackgrounds.find(item => item.id === background)?.colors || [background];
  const luminances = colors.map(color => {
    const channels = color.slice(1).match(/../g).map(hex => {
      const channel = parseInt(hex, 16) / 255;
      return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
    });
    return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
  });
  const blackContrast = (Math.min(...luminances) + .05) / .05;
  const whiteContrast = 1.05 / (Math.max(...luminances) + .05);
  node.dataset.avatarBackground = background;
  // Set properties through the DOM so custom colors work with the strict CSP.
  node.style.setProperty('--avatar-bg', avatarBackgroundStyle(background));
  node.style.setProperty('--avatar-ink', blackContrast >= whiteContrast ? '#000000' : '#ffffff');
}

export function applyAvatarBackgrounds(root) {
  for (const node of root.querySelectorAll('.bot-avatar[data-avatar-background]')) {
    setAvatarBackground(node, node.dataset.avatarBackground);
  }
}
