export default class AssertionReporter {
  asserted = new Set();
  onStepEnd(test, result, step) {
    if (step.category === 'expect') this.asserted.add(test.id);
  }
  onTestEnd(test) {
    if (this.asserted.has(test.id)) test.annotations.push({ type: 'autostage-has-assertion' });
  }
}
