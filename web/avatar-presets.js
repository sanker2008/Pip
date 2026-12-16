import { t } from './i18n.js';
import { avatarPaths, avatarBackground } from './avatar-catalog.js';
export { avatarBackground };
const names = [
  t('番茄豁牙'), t('瞌睡梨'), t('独眼毛栗'), t('鼓腮黄'), t('啵啵冻'), t('炉肚子'), t('奶团蝠'), t('提灯鱼'),
  t('花顶石'), t('莓莓卷角'), t('壳里亮'), t('珊瑚腮腮'), t('蓝毛拖把'), t('嘟嘴茶壶'), t('害羞银甲'), t('月耳兽'),
  t('冰冠獠牙'), t('珍珠蜗牛'), t('枫籽忍者'), t('红钳大力士'), t('气鼓鼓雷云'), t('琴键笑笑'), t('章鱼团子'), t('火龙果大王'),
  t('瞌睡闹钟'), t('紫伞菇'), t('荷叶相扑蛙'), t('薄荷臼齿'), t('星环滚滚'), t('针包刺猬'), t('泡泡海绵'), t('月眼绒蛾'),
  t('磁力豆'), t('螺角鲸'), t('扇贝珠珠'), t('拉链嘴'), t('拳套袋袋'), t('梅子饭团'), t('毛线咕噜'), t('拨号叮铃'),
  t('铜盔潜潜'), t('莲蓬宝'), t('紫甲小鲎'), t('礼帽企鹅'), t('晶洞肚肚'), t('风车转转'), t('云纹梦貘'), t('瓢虫斗篷'),
  t('变色卷尾'), t('爆米花头'), t('斗篷蝠鲼'), t('粉沙漏'), t('浪花虎鲸'), t('手风琴仔'), t('蒲公英绒球'), t('镜头眼'),
  t('粉甲穿山'), t('豌豆包'), t('独眼船长'), t('镜面舞球'), t('紫伞嘟嘟'), t('熔岩脸'), t('大嘴翠鸟'), t('流苏抱枕'),
  t('三眼骰子'), t('水滴鼻象'), t('双面戏偶'), t('卷胡子海象'), t('薄荷眉浣熊'), t('泡泡药锅'), t('爱心海豹'), t('松果团'),
  t('滚筒咕噜'), t('粉羽大嘴'), t('奶花仔'), t('琴弦圆圆'), t('圆镜雪鸮'), t('护目镜酸瓜'), t('星鼻鼹鼠'), t('枫叶脸'),
  t('方嘴鳄'), t('胡须乌贼'), t('拇指手套'), t('蓝墨瓶'), t('雪角羊'), t('柿饼脸'), t('蓝球瞪瞪'), t('水壶鲸'),
  t('三屏孔雀'), t('铲鼻包'), t('捕蝇大嘴'), t('顶球海豹'), t('莓酱吐司'), t('翘尾臭鼬'), t('折纸灯笼'), t('方角犀'),
];

export const avatarPresets = names.map((name, index) => ({
  name,
  path: avatarPaths[index],
}));

export const avatarBackgrounds = [
  {id:'tide', name:t('海盐薄荷'), colors:['#a4ecde','#8db8f2']},
  {id:'iris', name:t('鸢尾紫'), colors:['#c5dafe','#ad96ed']},
  {id:'peach', name:t('蜜桃粉'), colors:['#ffd1ac','#e5a0db']},
  {id:'sky', name:t('晴空蓝'), colors:['#a5eaff','#829cec']},
  {id:'meadow', name:t('青草绿'), colors:['#dcf3b6','#83d8be']},
  {id:'berry', name:t('莓果红'), colors:['#ffa8ba','#ca99ed']},
];

export function avatarBackgroundStyle(value) {
  const background = avatarBackground(value);
  if (background.startsWith('#')) return background;
  const preset = avatarBackgrounds.find(item => item.id === background);
  return preset ? 'linear-gradient(135deg,' + preset.colors.join(',') + ')' : '';
}

// Familiar platform colors are optional visual cues, never platform bindings.
export const avatarBackgroundPresets = [
  { name: t('微信绿'), color: '#07c160' },
  { name: t('飞书蓝'), color: '#3370ff' },
  { name: t('小红书红'), color: '#ff2442' },
  { name: t('淘宝橙'), color: '#ff5000' },
  { name: t('美团黄'), color: '#ffc300' },
  { name: t('B站粉'), color: '#fb7299' },
  { name: t('Telegram 天蓝'), color: '#26a5e4' },
  { name: t('Discord 蓝紫'), color: '#5865f2' },
  { name: t('Slack 深紫'), color: '#4a154b' },
  { name: t('GitHub 墨黑'), color: '#24292f' },
  { name: t('Amazon 金橙'), color: '#ff9900' },
  { name: t('Shopify 草绿'), color: '#95bf47' },
];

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
