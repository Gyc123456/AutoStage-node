// Read only the rendered table text. An editable table can expose far fewer
// controls than rows because the control list is capped. Never multiply counts
// by an assumed number of columns or add together different observations.
export function timeRowCounts(text = '') {
  if (text.length >= 14000) return;
  const counts = new Map();
  let ended = false;
  for (const line of text.split(/\r?\n/)) {
    const row = /^ *(\d{4}[-/]\d{1,2}[-/]\d{1,2} +\d{1,2}:\d{2}(?::\d{2})?)\t/.exec(line);
    if (!row) {
      if (counts.size && line.trim()) ended = true;
      continue;
    }
    if (ended) return; // Multiple tables cannot safely be combined.
    counts.set(row[1], (counts.get(row[1]) ?? 0) + 1);
  }
  if (counts.size < 2) return;
  const repeats = [...counts].filter(([, n]) => n > 1);
  const [example, occurrences] = repeats[0] ?? [];
  return { rows: [...counts.values()].reduce((sum, n) => sum + n, 0), distinct: counts.size,
    repeated: repeats.length, example, occurrences };
}

function tableName(snapshot) {
  const name = /(?:^|\n)([^\n\t]{2,32})\r?\n日期[：: ]/.exec(snapshot.text ?? '')?.[1].trim();
  return name && /数据|报表|明细|清单|统计|计划/.test(name) ? '「' + name + '」' : '表格';
}

function shortTime(value) {
  return value.replace(/(\d{2}:\d{2}):00$/, '$1');
}

function explainRepeatedTimes(finding, step) {
  if (finding.kind !== 'observation' || !/时间戳|时间标识|时间列|相同时间|重复时间/.test(finding.actual)) return;
  if (!/重复|相同时间|各[两二2]行/.test(finding.actual)) return;
  const stats = timeRowCounts(step.snapshot.text);
  if (!stats?.repeated) return;
  const { rows, distinct, repeated, example, occurrences } = stats;
  const found = /(\d+)\s*行[^。；\n]{0,20}?(\d+)\s*个(?:不同)?时间/.exec(finding.actual);
  const differs = found && (Number(found[1]) !== rows || Number(found[2]) !== distinct);
  const unclear = /无法.{0,12}区分|没有.{0,16}标识|未提供.{0,16}标识|缺少.{0,12}标识/.test(finding.actual);
  return {
    title: '同一时间有多行记录' + (unclear ? '，看不出每一行代表什么' : '，需要确认原因'),
    detail: '第 ' + step.id + ' 步采集的' + tableName(step.snapshot) + '中，' + rows + ' 行记录对应 ' + distinct
      + ' 个不同的时间，其中 ' + repeated + ' 个时间出现了多次。例如，' + shortTime(example) + ' 有 ' + occurrences + ' 行。',
    scope: (unclear ? '请确认同一时间的记录是否按设备、来源或时段分组。' : '') + '仅凭时间相同，无法判断数据是否重复录入。',
    correction: differs ? '原记录中的行数与页面文本不一致，以上数字按页面逐行重新统计。' : undefined
  };
}

function explainInput(finding, step, steps) {
  if (step.tool !== 'press' || step.value !== 'Tab' || step.error || step.skipped) return;
  const field = step.snapshot.controls?.find(item => item.id === step.target);
  const fill = steps.get(step.id - 1);
  if (!field || fill?.tool !== 'fill' || fill.target !== step.target || fill.error || fill.skipped) return;
  const before = fill.snapshot?.controls?.find(item => item.id === fill.target);
  if (!before || ['label', 'row', 'column', 'type'].some(key => before[key] !== field[key])) return;
  const label = (field.column || field.label || '').trim();
  if (!label || /密码|口令|密钥|验证码|手机|身份证|password|token|secret|captcha/i.test(label + field.type)) return;
  const value = String(fill.value ?? '');
  // Limit replayed inputs to short test data already disclosed in this finding.
  if (!/^(?:-?\d{1,9}(?:\.\d{1,8})?|[A-Za-z]{1,8})$/.test(value) || !finding.actual?.includes(value)) return;
  if (field.value !== value || before.value !== value) return;
  const negative = Number(value) < 0, letters = /^[A-Za-z]+$/.test(value);
  const missingError = /(?:未见|没有|未出现|未显示|缺少)[^；。\n]{0,16}(?:提示|反馈|错误|无效标记)/.test(finding.actual);
  const suspected = finding.kind === 'suspected';
  if (suspected && (!missingError || !(negative || letters))) return;
  if (!suspected && (finding.kind !== 'passed' || !/保留|未被丢弃|未被清空/.test(finding.actual))) return;
  const name = label.replace(/\s*[(（][^()（）]+[)）]$/, '') || label;
  const unit = /[(（]([^()（）]{1,14})[)）]$/.exec(label)?.[1];
  const shown = value + (unit && !letters ? ' ' + unit : '');
  const row = field.row?.trim();
  const position = row && /^\d{4}[-/]\d{1,2}[-/]\d{1,2} +\d{1,2}:\d{2}(?::\d{2})?$/.test(row)
    ? '在' + tableName(step.snapshot) + '中，找到 ' + shortTime(row) + ' 这一行，' : '';
  const title = suspected
    ? '「' + name + '」填入' + (negative ? '负数 ' : '字母 ') + value + ' 后，页面没有提示输入有误'
    : '「' + name + '」填入 ' + value + ' 后，离开输入框时' + (value === '0' ? '仍显示 0，没有变成空白' : '仍显示 ' + value);
  const button = step.snapshot.controls?.find(c => /^(保存修改|保存|提交)$/.test(c.label) && c.disabled === false);
  const unsaved = /存在未保存修改|有未保存的修改/.test(step.snapshot.text);
  const result = suspected ? '输入框仍显示 ' + value + '。' : '';
  const repeated = finding.retestOf && /复测复现|再次.{0,8}仍/.test(finding.actual) ? '再次测试时结果相同。' : '';
  const status = [unsaved && '页面提示有修改尚未保存', button && '「' + button.label + '」按钮可以点击'].filter(Boolean).join('，');
  const noSave = !/已(?:点击|执行)?[「“]?保存(?:修改|操作|成功)/.test(finding.actual)
    && /未(?:点击|执行|进行)[「“]?保存|不(?:点击|执行)?[「“]?保存|未验证(?:提交|后端)|仅核对输入/.test([finding.actual, finding.condition].join(' '));
  return {
    title,
    detail: position + '把「' + name + '」改为 ' + shown + '，按 Tab 键离开输入框。'
      + result + (status ? status + '。' : '') + repeated,
    scope: noSave ? (suspected ? '未测试点击保存后系统是否会拦截这个值。'
      : '只检查了输入框，没有验证保存后能否再次查到。') : undefined
  };
}

function explainQuery(finding, step) {
  const { text = '', controls = [] } = step.snapshot;
  const date = /(?:^|\n)日期[：:]\s*(\d{4}-\d{2}-\d{2})/.exec(text)?.[1];
  const control = controls.find(item => item.id === step.target);
  const actual = finding.actual ?? '';
  const where = date ? ' ' + date + ' 的' + tableName(step.snapshot) : '当前页面';
  if (step.tool === 'click' && !step.error && !step.skipped) {
    if (finding.kind === 'passed' && control?.label === '查询' && /旧结果|上一日|旧数据/.test(actual)) {
      const empty = text.split(/\r?\n/).find(line => line.length < 40 && /暂无.*数据|没有.*数据/.test(line) && actual.includes(line));
      if (empty && /不再有|已清除|已清空|未出现/.test(actual)) {
        return { title: '查询没有数据的日期时，页面清除了上次的查询结果',
          detail: '查询' + where + '后，页面显示“' + empty + '”，没有继续显示之前的数据。' };
      }
    }
    if (finding.kind === 'observation' && /^导出/.test(control?.label) && /未取得|未提供|未获取|没有拿到/.test(actual) && /文件/.test(actual)) {
      return { title: '点击导出后，测试没有拿到文件，无法核对内容',
        detail: '在' + where + '中点击了「' + control.label + '」。由于没有拿到文件，无法把导出内容与页面数据逐项比较。',
        scope: '还不能判断导出是否成功。' };
    }
  }
  if (finding.kind === 'observation' && date && /取消/.test(actual) && /未点击继续|未确认放弃/.test(actual)) {
    const other = controls.find(c => /^\d{4}-\d\d-\d\d$/.test(c.value) && c.value !== date && actual.includes(c.value));
    if (other && actual.includes(date) && /存在未保存修改/.test(text)) {
      return { title: '切换日期时取消了确认，页面仍显示原来的数据',
        detail: '日期框已改为 ' + other.value + '，但报表仍显示 ' + date + ' 的内容，之前的修改也还在。',
        scope: '没有选择继续查询，因此还不知道确认后会不会切换日期、清除未保存的修改。' };
    }
  }
}

export function explainFinding(finding, steps) {
  const last = (finding.evidence ?? []).map(id => steps.get(id)).filter(s => s?.snapshot).sort((a, b) => b.id - a.id)[0];
  if (!last) return;
  return explainRepeatedTimes(finding, last) || explainInput(finding, last, steps) || explainQuery(finding, last);
}

// Keep original evidence and model text intact. These short translations
// apply only to the reading view of older, unstructured summaries.
export function plainText(text) {
  return text
    .replace(/同框输入/g, '在同一个输入框中输入')
    .replace(/输入框失焦/g, '光标离开输入框')
    .replace(/按\s*Tab\s*失焦/g, '按 Tab 键离开输入框')
    .replace(/失焦后/g, '离开输入框后')
    .replace(/无无效反馈|未见无效反馈|缺少无效反馈/g, '没有提示输入有误')
    .replace(/无非数字反馈/g, '没有提示需要输入数字')
    .replace(/恢复原条件复测复现/g, '恢复原来的查询条件再测，仍出现相同问题')
    .replace(/复测复现/g, '再次测试时出现了同样的情况')
    .replace(/后半表未覆盖/g, '后面的记录还没有检查')
    .replace(/未取得可操作控件/g, '时，自动测试没有找到可点击的入口')
    .replace(/未覆盖的部分/g, '还没检查的部分')
    .replace(/未验证提交校验/g, '没有测试点击保存后系统会不会拦截')
    .replace(/未验证持久化/g, '没有验证数据能否保存');
}
