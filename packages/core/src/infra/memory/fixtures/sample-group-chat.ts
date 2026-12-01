import type { MemoryRawMessage } from '../types.js';

const BASE = Date.parse('2026-11-28T10:00:00+08:00');
const min = (offset: number) => BASE + offset * 60_000;

export const BUILTIN_SAMPLE_DATASET_ID = 'builtin-susuro-group-v1';
export const BUILTIN_SAMPLE_DATASET_NAME = '内置高仿真多人群聊样本（70条 · 含黑话/外号/立场反转）';

export const BUILTIN_SAMPLE_MESSAGES: readonly MemoryRawMessage[] = [
  // Cluster 1: Gateway migration + hardware debate + food chatter + spam (msgs 1-20)
  { msg_id: 'm101', timestamp: min(0), sender_id: 'u_kevin', sender_name: '老K', content: '早，昨晚把 Susuro 网关层从 Python 迁到 Node 24 + node:sqlite，内存少了一半。', reply_to: null },
  { msg_id: 'm102', timestamp: min(1), sender_id: 'u_azhe', sender_name: '阿哲', content: '牛的 K总，SQLite WAL 在高并发下锁表吗？', reply_to: 'm101' },
  { msg_id: 'm103', timestamp: min(2), sender_id: 'u_momo', sender_name: '摸鱼小王', content: '[图片]', reply_to: null },
  { msg_id: 'm104', timestamp: min(2.2), sender_id: 'u_lin', sender_name: '林深', content: '+1', reply_to: null },
  { msg_id: 'm105', timestamp: min(3), sender_id: 'u_kevin', sender_name: '老K', content: '单写多读完全够用，busy_timeout 配成 3000ms 基本零报错。对了这季度准备重做 Rust CLI 工具链。', reply_to: 'm102' },
  { msg_id: 'm106', timestamp: min(4), sender_id: 'u_azhe', sender_name: '阿哲', content: '我上个月跟大家说过吧，4090 配 Linux 工作站战十年，绝对不买 Mac Studio 这种智商税！', reply_to: null },
  { msg_id: 'm107', timestamp: min(5), sender_id: 'u_su', sender_name: '苏苏', content: '哈哈哈 [表情:狗头]', reply_to: null },
  { msg_id: 'm108', timestamp: min(6), sender_id: 'u_momo', sender_name: '摸鱼小王', content: '话说中午去吃楼下那家潮汕牛肉火锅还是沙县？', reply_to: null },
  { msg_id: 'm109', timestamp: min(7), sender_id: 'u_lin', sender_name: '林深', content: '看老K昨晚写的那个 300 行大 if-else 防火墙补丁，只能说“非常优雅”。', reply_to: 'm101' },
  { msg_id: 'm110', timestamp: min(8), sender_id: 'u_kevin', sender_name: 'Kevin', content: '林深你礼貌吗，那是紧急止血版好吧，今晚发车重构。', reply_to: 'm109' },
  { msg_id: 'm111', timestamp: min(9), sender_id: 'u_su', sender_name: '苏苏', content: '牛肉火锅发车吗？算我一个', reply_to: 'm108' },
  { msg_id: 'm112', timestamp: min(10), sender_id: 'u_lin', sender_name: '林深', content: '我其实挺焦虑的，最近需求排太满了，我准备下个月提离职回杭州休整三个月。', reply_to: null },
  { msg_id: 'm113', timestamp: min(11), sender_id: 'u_azhe', sender_name: '哲哥', content: '别冲动啊，先把这期 Memory Lab 验收过了再说。', reply_to: 'm112' },
  { msg_id: 'm114', timestamp: min(12), sender_id: 'u_momo', sender_name: '摸鱼小王', content: '+1', reply_to: null },
  { msg_id: 'm115', timestamp: min(13), sender_id: 'u_momo', sender_name: '摸鱼小王', content: '+1', reply_to: null },
  { msg_id: 'm116', timestamp: min(14), sender_id: 'u_su', sender_name: '苏苏', content: '我刚在楼下买了个超大冰美式当赛博电子榨菜配 B 站技术区视频。', reply_to: null },
  { msg_id: 'm117', timestamp: min(15), sender_id: 'u_kevin', sender_name: 'K总', content: '周末我们约在西溪湿地旁边那家咖啡馆碰一下原型图？', reply_to: null },
  { msg_id: 'm118', timestamp: min(16), sender_id: 'u_azhe', sender_name: '阿哲', content: '行，我顺便把嵌入向量索引基准测试带过去。', reply_to: 'm117' },

  // Silence gap 1: +45 min -> Cluster 2 (msgs 19-38)
  { msg_id: 'm119', timestamp: min(62), sender_id: 'u_lin', sender_name: '林深', content: '刚拉着测试给 Memory Lab 上强度，用 50 条并发群聊压了一波 sqlite-vec。', reply_to: null },
  { msg_id: 'm120', timestamp: min(63), sender_id: 'u_kevin', sender_name: '老K', content: '结果咋样？余弦检索延迟在 2ms 以内吗？', reply_to: 'm119' },
  { msg_id: 'm121', timestamp: min(64), sender_id: 'u_lin', sender_name: '林深', content: '128 维实测不到 1ms，而且实体别名「K总」「Kevin」都能靠向量 Top-K 召回对上号。', reply_to: 'm120' },
  { msg_id: 'm122', timestamp: min(65), sender_id: 'u_su', sender_name: '苏苏', content: '666 [表情:赞]', reply_to: null },
  { msg_id: 'm123', timestamp: min(66), sender_id: 'u_momo', sender_name: '摸鱼小王', content: '[图片]', reply_to: null },
  { msg_id: 'm124', timestamp: min(67), sender_id: 'u_momo', sender_name: '摸鱼小王', content: '笑死', reply_to: null },
  { msg_id: 'm125', timestamp: min(68), sender_id: 'u_azhe', sender_name: '阿哲', content: '今天公司食堂红烧肉居然卖完了，被迫点外卖，今天心情直接跌停。', reply_to: null },
  { msg_id: 'm126', timestamp: min(69), sender_id: 'u_su', sender_name: '苏苏', content: '那哲哥今晚要不要去吃那家日料放题补回来？', reply_to: 'm125' },
  { msg_id: 'm127', timestamp: min(70), sender_id: 'u_azhe', sender_name: '阿哲', content: '不了，今晚还要帮运维盯腾讯云广州节点的 SSL 证书续签。', reply_to: 'm126' },
  { msg_id: 'm128', timestamp: min(71), sender_id: 'u_kevin', sender_name: '老K', content: '我之前配的模型网关 /models 页加了个一键测试连通，等会合入 main 分支。', reply_to: null },
  { msg_id: 'm129', timestamp: min(72), sender_id: 'u_lin', sender_name: '林深', content: '太好了，省得每次都要 curl 测 base_url 对不对。', reply_to: 'm128' },
  { msg_id: 'm130', timestamp: min(73), sender_id: 'u_momo', sender_name: '摸鱼小王', content: '非常优雅！这次不是反话，是真的优雅。', reply_to: 'm128' },
  { msg_id: 'm131', timestamp: min(74), sender_id: 'u_su', sender_name: '苏苏', content: '话说小王你不是说要学 Rust 吗，怎么天天发表情包？', reply_to: 'm123' },
  { msg_id: 'm132', timestamp: min(75), sender_id: 'u_momo', sender_name: '摸鱼小王', content: '表情包是第一生产力，Rust 编译器骂人太凶了我还在跟借用检查器搏斗。', reply_to: 'm131' },
  { msg_id: 'm133', timestamp: min(76), sender_id: 'u_kevin', sender_name: 'Kevin', content: '刚发现前两天有个反话黑话误判，模型把群里吐槽代码「非常优雅」当成正向夸奖写进老K画像了。', reply_to: null },
  { msg_id: 'm134', timestamp: min(77), sender_id: 'u_lin', sender_name: '林深', content: '哈哈哈哈，所以 Prompt 里必须要求对比上下文语气并带 evidence_ids。', reply_to: 'm133' },
  { msg_id: 'm135', timestamp: min(78), sender_id: 'u_azhe', sender_name: '哲哥', content: '哈哈', reply_to: null },

  // Silence gap 2: next afternoon (+22 hours) -> Cluster 3: Stance change 1 (msgs 36-53)
  { msg_id: 'm136', timestamp: min(1400), sender_id: 'u_lin', sender_name: '林深', content: '各位报告个最新情况：昨天跟老板聊完，老板拍板给我涨薪 25% 并让我负责 Memory Lab 架构，我不离职了，先留一年！', reply_to: null },
  { msg_id: 'm137', timestamp: min(1401), sender_id: 'u_kevin', sender_name: '老K', content: '恭喜林神！今晚发车请客！', reply_to: 'm136' },
  { msg_id: 'm138', timestamp: min(1402), sender_id: 'u_su', sender_name: '苏苏', content: '老板给力啊，这波直接原地起飞', reply_to: 'm136' },
  { msg_id: 'm139', timestamp: min(1403), sender_id: 'u_momo', sender_name: '摸鱼小王', content: '[表情:滑稽]', reply_to: null },
  { msg_id: 'm140', timestamp: min(1404), sender_id: 'u_momo', sender_name: '摸鱼小王', content: '恭喜发车！', reply_to: 'm137' },
  { msg_id: 'm141', timestamp: min(1406), sender_id: 'u_azhe', sender_name: '阿哲', content: '顺带一提，我最近在看本地跑 70B 量化模型，4090 24G 显存有点捉襟见肘了…', reply_to: null },
  { msg_id: 'm142', timestamp: min(1407), sender_id: 'u_kevin', sender_name: 'K总', content: '你上个月不是刚立 flag 绝对不碰 Mac Studio 吗？', reply_to: 'm141' },
  { msg_id: 'm143', timestamp: min(1408), sender_id: 'u_azhe', sender_name: '阿哲', content: '先看看参数嘛，我还没松口呢，统一内存再香价格也离谱。', reply_to: 'm142' },
  { msg_id: 'm144', timestamp: min(1409), sender_id: 'u_su', sender_name: '苏苏', content: '我最近新养了一只布偶猫叫“年糕”，每天下班撸猫简直治愈一切！', reply_to: null },
  { msg_id: 'm145', timestamp: min(1410), sender_id: 'u_lin', sender_name: '林深', content: '速发猫图别逼我求你', reply_to: 'm144' },
  { msg_id: 'm146', timestamp: min(1411), sender_id: 'u_su', sender_name: '苏苏', content: '[图片]', reply_to: 'm145' },
  { msg_id: 'm147', timestamp: min(1412), sender_id: 'u_momo', sender_name: '摸鱼小王', content: '好肥！', reply_to: 'm146' },
  { msg_id: 'm148', timestamp: min(1413), sender_id: 'u_kevin', sender_name: '老K', content: '西溪湿地咖啡馆明天下午三点半见，大家都别迟到。', reply_to: null },
  { msg_id: 'm149', timestamp: min(1414), sender_id: 'u_azhe', sender_name: '阿哲', content: '收到', reply_to: 'm148' },
  { msg_id: 'm150', timestamp: min(1415), sender_id: 'u_lin', sender_name: '林深', content: '收到，我会带上重构后的图谱 Diff 设计稿。', reply_to: 'm148' },
  { msg_id: 'm151', timestamp: min(1416), sender_id: 'u_su', sender_name: '苏苏', content: '好滴', reply_to: null },
  { msg_id: 'm152', timestamp: min(1417), sender_id: 'u_momo', sender_name: '摸鱼小王', content: '+1', reply_to: null },

  // Silence gap 3: 2 days later -> Cluster 4: Hardware reversal & wrap-up (msgs 53-70)
  { msg_id: 'm153', timestamp: min(4200), sender_id: 'u_azhe', sender_name: '阿哲', content: '打脸了兄弟们……刚刚真香直接下单了 M3 Ultra 顶配 Mac Studio，512G 统一内存跑本地大模型太爽了。', reply_to: null },
  { msg_id: 'm154', timestamp: min(4201), sender_id: 'u_kevin', sender_name: 'Kevin', content: '真香定律永不缺席！把之前的 4090 工作站出给我？', reply_to: 'm153' },
  { msg_id: 'm155', timestamp: min(4202), sender_id: 'u_azhe', sender_name: '哲哥', content: '行啊，4090 挂闲鱼之前先紧着 K总，周末搬过去。', reply_to: 'm154' },
  { msg_id: 'm156', timestamp: min(4203), sender_id: 'u_lin', sender_name: '林深', content: '我把 Susuro 的 Memory Lab 第四版接口联调完了，现在支持直接导入真实群聊历史。', reply_to: null },
  { msg_id: 'm157', timestamp: min(4204), sender_id: 'u_su', sender_name: '苏苏', content: '我今天还发现“上强度”在咱们群里专门指压测或疯狂塞需求，外人根本听不懂。', reply_to: 'm156' },
  { msg_id: 'm158', timestamp: min(4205), sender_id: 'u_momo', sender_name: '摸鱼小王', content: '确实，“发车”也是指开干或者团建拼单，跟汽车半毛钱关系没有。', reply_to: 'm157' },
  { msg_id: 'm159', timestamp: min(4206), sender_id: 'u_lin', sender_name: '林深', content: '正好让社交记忆层把这两个黑话增量沉淀下来，顺便看看图谱合并有没有把 Kevin 和 K总 合为一个 Person 节点。', reply_to: 'm158' },
  { msg_id: 'm160', timestamp: min(4207), sender_id: 'u_kevin', sender_name: '老K', content: '顺便把“赛博电子榨菜”也加进去，特指摸鱼或者吃饭时必看的下饭视频/音频。', reply_to: 'm159' },
  { msg_id: 'm161', timestamp: min(4208), sender_id: 'u_azhe', sender_name: '阿哲', content: '对了，我刚把广州节点的证书自动化脚本迁到 Susuro 文档里了，后面谁值班都能一键跑。', reply_to: null },
  { msg_id: 'm162', timestamp: min(4209), sender_id: 'u_su', sender_name: '苏苏', content: '[表情:玫瑰]', reply_to: null },
  { msg_id: 'm163', timestamp: min(4210), sender_id: 'u_momo', sender_name: '摸鱼小王', content: '666', reply_to: null },
  { msg_id: 'm164', timestamp: min(4211), sender_id: 'u_momo', sender_name: '摸鱼小王', content: '对了下周三晚上产品和研发一起聚餐，地点定在文一路的海底捞，能来的扣 1。', reply_to: null },
  { msg_id: 'm165', timestamp: min(4212), sender_id: 'u_kevin', sender_name: '老K', content: '1，带林深一起过去庆祝架构立项。', reply_to: 'm164' },
  { msg_id: 'm166', timestamp: min(4213), sender_id: 'u_lin', sender_name: '林深', content: '没问题，周三见！', reply_to: 'm165' },
  { msg_id: 'm167', timestamp: min(4214), sender_id: 'u_su', sender_name: '苏苏', content: '算我一个，刚好聊下前端 SVG 力导向图的配色。', reply_to: 'm164' },
  { msg_id: 'm168', timestamp: min(4215), sender_id: 'u_azhe', sender_name: '阿哲', content: '来来来，Mac Studio 到货了我也抱去当话题（开玩笑，太沉了）。', reply_to: 'm164' },
  { msg_id: 'm169', timestamp: min(4216), sender_id: 'u_momo', sender_name: '摸鱼小王', content: '收到，一共 5 位，我先去美团排号发车。', reply_to: 'm168' },
  { msg_id: 'm170', timestamp: min(4217), sender_id: 'u_su', sender_name: '苏苏', content: '晚安~ [表情:月亮]', reply_to: null },
];
