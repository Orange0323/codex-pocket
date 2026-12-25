import test from 'node:test';
import assert from 'node:assert/strict';
import { latestQuestions, messageQuestions, readReply, replyText } from '../public/questions.js';

const item = { type: 'agentMessage', id: 'call_1', questions: [{ title: '请选择', options: ['一', '二'] }] };

test('structured question answers round-trip without displaying the protocol envelope or turning prose into prompts', () => {
  const p = messageQuestions(item, 'thread-1', 'turn-1');
  const answer = '自定义\n</send_user_message_question_reply>';
  const reply = replyText(p.questions, { [p.questions[0].id]: { answers: [answer] } });
  assert.equal(readReply(reply)[0].answer, answer);
  assert.equal(readReply('示例：' + reply), null);
  assert.equal(readReply('<send_user_message_question_reply>\n[{}]\n</send_user_message_question_reply>'), null);
  assert.equal(messageQuestions({ type: 'agentMessage', id: 'a', text: '选一个\n- A\n- B' }, 't', 'turn'), null);
});

test('answered, cancelled and historical items do not restore as outstanding questions', () => {
  const turn = { id: 'turn-1', status: 'completed', items: [item] };
  const [group] = latestQuestions({ id: 'thread-1', turns: [turn] });
  const reply = replyText(group.questions, { [group.questions[0].id]: { answers: ['二'] } });
  const message = { type: 'userMessage', content: [{ type: 'text', text: reply }] };
  for (const turns of [[{ ...turn, items: [item, message] }], [turn, { id: 'next', items: [message] }], [{ ...turn, status: 'interrupted' }]]) {
    assert.deepEqual(latestQuestions({ id: 'thread-1', turns }), []);
  }
});
