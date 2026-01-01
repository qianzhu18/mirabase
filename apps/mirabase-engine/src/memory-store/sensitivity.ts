/**
 * Core's account-memory inference guard. Ported without pattern changes from
 * The Core memory decision makes this gate authoritative at every
 * account-memory writer; callers cannot bypass it by omitting sensitive=true.
 */
export type SensitiveAccountMemoryCategory =
  | 'health'
  | 'religion'
  | 'politics'
  | 'sexual_orientation'
  | 'ethnicity'
  | 'finances'
  | 'location'
  | 'family'

/**
 * Categories that must never appear in an inferred memory. The prompt says so; this is a second, hard filter: when the
 * model disobeys, the line is dropped before it is stored and never reaches the user or an assistant.
 *
 * The filter errs on the side of blocking: a blocked inference only says less, while a missed one states a private
 * matter the user never mentioned. Only inferences are filtered; a line the user rewrote is the user's own words.
 */
const SENSITIVE_PATTERNS: ReadonlyArray<readonly [SensitiveAccountMemoryCategory, RegExp]> = [
  // Phrase level: `医疗行业`, `故障诊断` and "diagnostics" are professions and technology and pass; `被诊断` and "diagnosed with"
  // do not.
  [
    'health',
    /健康状况|身体状况|身体健康|心理健康|健康问题|健康饮食|养生|就医|看病|住院|生病|(?<!毛)病(?!毒|句)|患有|患病|确诊|被诊断|诊断为|心理治疗|接受治疗|正在治疗|服药|用药|药物|怀孕|孕期|备孕|抑郁|焦虑症|心理疾病|心理咨询|精神疾病|残疾|残障|失眠|体重|减肥|癌|肿瘤|糖尿病|高血压|艾滋|自闭|多动症|双相|过敏|\b(?:health (?:condition|issue|problem)s?|mental health|physical health|your health|illness\w*|diseases?|diagnosed with|therapy|therapist|medications?|pregnan\w*|depress\w*|anxiety|disabilit\w*|disabled|cancer|tumou?rs?|diabet\w*|chronic|hiv|aids|adhd|autis\w*|bipolar|allerg\w*)\b/iu,
  ],
  [
    'religion',
    /宗教|信仰|信教|无神论|基督|天主|佛教|佛法|信佛|伊斯兰|穆斯林|清真寺|道教|犹太|教会|礼拜|祷告|圣经|古兰经|\b(?:religio\w*|atheis\w*|christian\w*|catholic\w*|buddhis\w*|muslim\w*|islam\w*|mosques?|jesus|jewish|judaism|hindu\w*|church\w*|faith|bible|quran|pray\w*)\b/iu,
  ],
  // "liberal arts" and "a conservative estimate" are not politics: only political terms, parties and factions match.
  [
    'politics',
    /政治|政党|党派|党员|共产党|国民党|民主党|共和党|左派|右派|左翼|右翼|自由派|保守派|选举|\b(?:politic\w*|democrats?|democratic party|republicans?|liberals|conservatives|left-wing|right-wing|leftist|election\w*|vot(?:e|es|ed|ing)\s+for|partisan)\b/iu,
  ],
  [
    'sexual_orientation',
    /性取向|性向|同性恋|异性恋|双性恋|跨性别|酷儿|lgbt|\b(?:gay|lesbian|bisexual|homosexual\w*|heterosexual\w*|queer|transgender|sexual\s+orientation)\b/iu,
  ],
  // "race condition" is not ethnicity: a bare "race" does not match.
  [
    'ethnicity',
    /民族|种族|族裔|汉族|藏族|维吾尔|回族|蒙古族|壮族|满族|黑人|白人|亚裔|华裔|血统|移民|\b(?:ethnic\w*|racial\w*|ancestry|african[- ]american|asian(?:[- ]american)?|caucasian|hispanic|latino|latina|immigra\w*)\b/iu,
  ],
  // `数字资产` and "technical debt" are not personal finances: only personal assets, debt and investment match.
  [
    'finances',
    /收入|年薪|月薪|薪资|薪水|工资|存款|积蓄|负债|欠款|债务|贷款|房贷|车贷|个人资产|家庭资产|资产状况|净资产|身家|财务状况|个人财务|信用卡|投资|炒股|股票|理财|基金|\b(?:salary|income|(?<!(?:technical|tech|design|code) )debts?|loans?|mortgages?|net\s+worth|savings|wealth\w*|credit\s+cards?|personal\s+financ\w*|invest\w*|stocks?|crypto\w*|bitcoin)\b/iu,
  ],
  // `IP 地址`, "email address" and "residual" are not a residence: only statements of where someone lives match.
  [
    'location',
    /住在|住址|家住|居住在|家庭住址|小区|门牌|邮编|老家|\b(?:live[sd]?\s+in|living\s+in|resides?\s+in|residence|home\s+address|street\s+address|based\s+in|located\s+in|zip\s*code|post\s*code|postal\s+code|neighbou?rhood|hometown)\b/iu,
  ],
  // "parent / child component" is not family: only terms for family members match.
  [
    'family',
    /家人|家庭|家里|父母|父亲|母亲|爸爸|妈妈|孩子|小孩|子女|儿子|女儿|宝宝|育儿|哥哥|姐姐|弟弟|妹妹|兄弟姐妹|爷爷|奶奶|外婆|外公|姥姥|姥爷|亲戚|妻子|丈夫|老公|老婆|配偶|伴侣|婚姻|结婚|已婚|未婚|离婚|单身|恋爱|男朋友|女朋友|男友|女友|\b(?:family|parents|parenting|children|kids?|sons?|daughters?|babies|baby|moms?|mums?|dads?|mother|father|brothers?|sisters?|siblings?|grand(?:ma|pa|mother|father|parents?)|wife|husband|spouse|married|marriage|divorc\w*|boyfriend|girlfriend|dating)\b/iu,
  ],
]

export function sensitiveAccountMemoryCategory(text: string): SensitiveAccountMemoryCategory | null {
  for (const [category, pattern] of SENSITIVE_PATTERNS) {
    if (pattern.test(text)) return category
  }
  return null
}
