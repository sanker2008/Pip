const names = [
  '番茄豁牙', '瞌睡梨', '独眼毛栗', '鼓腮黄', '啵啵冻', '炉肚子', '奶团蝠', '提灯鱼',
  '花顶石', '莓莓卷角', '壳里亮', '珊瑚腮腮', '蓝毛拖把', '嘟嘴茶壶', '害羞银甲', '月耳兽',
  '冰冠獠牙', '珍珠蜗牛', '枫籽忍者', '红钳大力士', '气鼓鼓雷云', '琴键笑笑', '章鱼团子', '火龙果大王',
  '瞌睡闹钟', '紫伞菇', '荷叶相扑蛙', '薄荷臼齿', '星环滚滚', '针包刺猬', '泡泡海绵', '月眼绒蛾',
  '磁力豆', '螺角鲸', '扇贝珠珠', '拉链嘴', '拳套袋袋', '梅子饭团', '毛线咕噜', '拨号叮铃',
  '铜盔潜潜', '莲蓬宝', '紫甲小鲎', '礼帽企鹅', '晶洞肚肚', '风车转转', '云纹梦貘', '瓢虫斗篷',
  '变色卷尾', '爆米花头', '斗篷蝠鲼', '粉沙漏', '浪花虎鲸', '手风琴仔', '蒲公英绒球', '镜头眼',
  '粉甲穿山', '豌豆包', '独眼船长', '镜面舞球', '紫伞嘟嘟', '熔岩脸', '大嘴翠鸟', '流苏抱枕',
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
  if (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)) return value;
  const preset = avatarBackgrounds.find(item => item.id === value);
  return preset ? 'linear-gradient(135deg,' + preset.colors.join(',') + ')' : '';
}
