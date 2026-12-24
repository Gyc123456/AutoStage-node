import { stepDescription } from './report-text.mjs';
import { pageModule, evidenceModule } from './exploration-modules.mjs';

const clip = (value, limit = 160) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
const sensitive = /密码|口令|验证码|密钥|password|captcha|one-time-code|secret|token/i;
const names = { input: '输入框', textarea: '文本框', select: '下拉框', button: '按钮', a: '链接',
  combobox: '下拉框', option: '选项', tab: '页签', menuitem: '菜单项', checkbox: '复选框', radio: '单选项' };

function controlName(control, id) {
  const type = names[control?.role] || names[control?.tag] || '控件';
  const cell = [control?.row && clip(control.row, 36), control?.column].filter(Boolean).join(' · ');
  const label = control?.column ? cell : control?.label || cell;
  return label ? type + '「' + clip(label, 86) + '」' : type + (id ? ' ' + id : '');
}

export function explorationActivity(answer, snapshot, steps, id) {
  const control = snapshot.controls?.find(c => c.id === answer.target);
  const target = controlName(control, answer.target);
  const hidden = control?.type === 'password' || sensitive.test(target);
  const key = /^(Tab|Enter|Escape|ArrowUp|ArrowDown|Space)$/.test(answer.value) ? answer.value : '指定按键';
  const actions = {
    observe: '等待页面更新并重新读取控件', click: '点击' + target, fill: '在' + target + '填写内容',
    select: '在' + target + '选择选项', press: '在' + target + '按下 ' + key,
    scroll: answer.value === 'up' ? '向上滚动页面' : '向下滚动页面',
    navigate: '打开同站业务页面', read_file: '阅读第 ' + answer.file + ' 份附件',
    search_files: '检索附件中的测试依据', record: '记录' + ({ suspected: '疑似问题', passed: '通过项', observation: '观察项' }[answer.finding?.kind] || '发现')
      + '「' + clip(answer.finding?.title, 80) + '」', finish: '核对清单并整理本轮结论'
  };
  return { step: id, ruleId: answer.ruleId,
    module: answer.finding ? evidenceModule(new Map(steps.map(s => [s.id, s])), answer.finding.evidence) : pageModule(snapshot),
    action: hidden ? '检查登录或验证控件' : actions[answer.tool],
    reason: hidden || sensitive.test(answer.reason) ? '' : clip(answer.reason, 240) };
}

export function documentActivity(step, number, module, title) {
  const hidden = sensitive.test([step.selector, step.target?.name, step.description].join(' '));
  const element = step.target?.kind === 'tableCell' ? [step.target.row, step.target.column].join(' · ')
    : step.target?.name || /^(?:#|\.)[\w-]+$/.test(step.selector) && step.selector;
  const target = element ? '「' + clip(element, 80) + '」' : '目标控件';
  const actions = { goto: '打开测试页面', request: '发送 ' + step.method + ' 接口请求',
    fill: '在' + target + '填写内容', select: '在' + target + '选择选项', click: '点击' + target };
  const action = hidden ? '检查验证控件' : actions[step.action] || stepDescription({ ...step, description: undefined }).replace('目标页面元素', target);
  const reason = !hidden && step.description ? step.description : title.replace(/^\[\d+\]\s*/, '');
  return { step: number, module: clip(module, 70), action: clip(action), reason: hidden ? '' : clip(reason, 200) };
}
