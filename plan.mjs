import { z } from 'zod';

const text = z.string().trim().min(1).max(1000);
const relativePath = text.refine(value => /^\/(?!\/)[^\\\r\n]*$/.test(value), '使用同站相对路径，例如 /login');
const selector = text.max(300);
export const targetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('role'), role: z.enum(['heading', 'button', 'textbox', 'dialog', 'link', 'status', 'alert', 'columnheader', 'rowheader']), name: z.string().max(250) }).strict(),
  z.object({ kind: z.literal('label'), name: text.max(250) }).strict(),
  z.object({ kind: z.literal('text'), name: text.max(250) }).strict(),
  z.object({ kind: z.literal('labelValue'), name: text.max(250), tag: z.enum(['strong', 'b', 'output', 'dd']) }).strict(),
  z.object({ kind: z.literal('tableCell'), row: text.max(250), column: text.max(250), tableSelector: selector.optional(), control: z.boolean().default(true) }).strict(),
].map(schema => schema.extend({ dialog: text.max(250).optional() })));
const jsonValue = z.union([z.string().max(4000), z.number().finite(), z.boolean(), z.null()]);
const comparison = z.object({
  field: text.max(150).optional(),
  equals: jsonValue
}).strict();

const step = z.discriminatedUnion('action', [
  z.object({ action: z.literal('goto'), path: relativePath }).strict(),
  z.object({ action: z.literal('click'), selector }).strict(),
  z.object({ action: z.literal('fill'), selector, value: z.string().max(4000) }).strict(),
  z.object({ action: z.literal('select'), selector, value: text }).strict(),
  z.object({ action: z.literal('blur'), selector }).strict(),
  z.object({ action: z.literal('visible'), selector }).strict(),
  z.object({ action: z.literal('text'), selector, expected: text }).strict(),
  z.object({ action: z.literal('value'), selector, expected: z.string().max(4000) }).strict(),
  z.object({ action: z.literal('observe'), selector, property: z.enum(['text', 'value']) }).strict(),
  z.object({
    action: z.literal('request'),
    path: relativePath,
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
    body: z.record(z.union([jsonValue, z.array(jsonValue).max(50)])).optional(),
    status: z.number().int().min(100).max(599).optional(),
    check: comparison.extend({ field: text.max(150) }).optional(),
    observe: text.max(150).optional()
  }).strict()
  , ...['editable', 'readonly', 'enabled'].map(action => z.object({ action: z.literal(action), selector, expected: z.boolean() }).strict()),
  z.object({ action: z.literal('count'), selector, expected: z.number().int().min(0).max(10000) }).strict(),
  z.object({ action: z.literal('texts'), selector, expected: z.array(z.string().max(1000)).min(1).max(650) }).strict()
].map(schema => schema.extend({ description: z.string().trim().min(1).max(500).optional(),
  expectation: z.number().int().min(1).max(30).optional(),
  ...(schema.shape.selector ? { selector: selector.optional(), target: targetSchema.optional() } : {})
}))).superRefine((value, ctx) => {
  if (!['goto', 'request'].includes(value.action) && !value.selector && !value.target) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '页面步骤须提供 selector 或 target' });
  }
});
const testCase = z.object({
  module: text,
  category: text,
  title: text,
  source: text.optional(),
  precondition: text.optional(),
  expectedResults: z.array(z.string().max(1500)).max(30).optional(),
  incompleteExpected: z.boolean().default(false),
  blocked: text.optional(),
  steps: z.array(step).max(30)
}).strict().superRefine((value, ctx) => {
  if (!value.blocked && !value.steps.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['steps'], message: '请提供步骤或说明阻塞原因' });
  }
});
export const planSchema = z.object({
  title: text,
  cases: z.array(testCase).min(1)
}).strict();

export function hasAssertion(item) {
  return item.steps.some(step => ['visible', 'text', 'value', 'editable', 'readonly', 'enabled', 'count', 'texts'].includes(step.action)
    || (step.action === 'request' && (step.status !== undefined || step.check)));
}
