// Codex sends interactive RPCs and separate, non-blocking questions on agent
// messages. Only structured fields identify a question, never message prose.
export function messageQuestions(item, threadId, turnId) {
  if (item?.type !== 'agentMessage' || typeof item.id !== 'string' || !item.id ||
      !Array.isArray(item.questions) || !item.questions.length || !turnId) return null;
  const questions = [];
  for (const [index, question] of item.questions.entries()) {
    if (typeof question?.title !== 'string' || !question.title.trim()) return null;
    const options = Array.isArray(question.options) ? question.options
      .filter(label => typeof label === 'string' && label.trim()).map(label => ({ label })) : [];
    questions.push({
      id: JSON.stringify(['request_user_input_async', item.id, index]),
      question: question.title, options,
    });
  }
  return { threadId, turnId, itemId: item.id, questions, isBlocking: false, fromMessage: true };
}

export function replyText(questions, answers) {
  const replies = questions.map(q => ({
    questionItemId: q.id, question: q.question, answer: answers[q.id].answers[0],
  }));
  return '<send_user_message_question_reply>\n' + JSON.stringify(replies).replaceAll('<', '\\u003c') +
    '\n</send_user_message_question_reply>';
}

export function readReply(text) {
  const match = typeof text === 'string' && text.startsWith('<send_user_message_question_reply>') &&
    text.match(/^<send_user_message_question_reply>\s*(\[[\s\S]*\])\s*<\/send_user_message_question_reply>\s*$/);
  if (!match) return null;
  try {
    const rows = JSON.parse(match[1]);
    if (!rows.length) return null;
    for (const row of rows) {
      const id = JSON.parse(row.questionItemId);
      if (!Array.isArray(id) || id[0] !== 'request_user_input_async' || typeof id[1] !== 'string' ||
          !Number.isInteger(id[2]) || typeof row.question !== 'string' || typeof row.answer !== 'string') return null;
    }
    return rows;
  } catch { return null; }
}

// Restore questions from the latest turn only. An old transcript, a cancelled
// turn or text that merely looks like an option list must not start a new task.
export function latestQuestions(thread) {
  const turn = thread?.turns?.at(-1);
  if (!turn?.items?.length || ['failed', 'interrupted'].includes(turn.status)) return [];
  const answered = new Set(), groups = [];
  for (let i = turn.items.length - 1; i >= 0; i--) {
    const item = turn.items[i];
    if (item.type === 'userMessage') {
      const rows = readReply(item.content?.[0]?.text);
      if (!rows) break;
      for (const row of rows) answered.add(row.questionItemId);
      continue;
    }
    const group = messageQuestions(item, thread.id, turn.id);
    if (group && !group.questions.some(q => answered.has(q.id))) groups.unshift(group);
  }
  return groups;
}
