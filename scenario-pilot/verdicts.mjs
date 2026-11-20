export function readJudgeVerdicts(criteria, raw = []) {
  let complete = raw.length === criteria.length;
  const verdicts = criteria.map((criterion, index) => {
    const entry = raw[index];
    const valid = entry && entry.criterion === criterion && typeof entry.requirement === 'string' && entry.requirement.trim() && typeof entry.reasoning === 'string' && entry.reasoning.trim() && entry.reasoning !== 'The judge returned no verdict for this criterion.' && ['passed', 'failed', 'inconclusive'].includes(entry.status) && !criteria.some((other, otherIndex) => otherIndex !== index && entry.requirement === other);
    if (valid) return entry;
    complete = false;
    return { criterion, requirement: criterion, status: 'inconclusive', reasoning: '裁判缺少有效的逐项判断，或判定与标准发生错配，不能作为通过或失败依据。' };
  });
  return { verdicts, complete };
}
