import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import {
  externalChatbotIntentAllowed,
  generateExternalChatbotAnswer,
  generateStaffAssistantAnswer,
} from "../src/modules/chatbot/chatbot.ai.js";
import { MISTRAL_MODEL } from "../src/lib/mistral.js";
import { staffAssistantMessageSchema } from "../src/modules/chatbot/chatbot.schemas.js";

const testApiKey = "synthetic-test-key";

test("common reminder questions get short replies without calling the model", async () => {
  const examples = [
    ["How to prepare a Reminder", "HELP", "en", /Prepare a reminder.*Match records and preview.*Confirm and queue/s],
    ["How do I prepare an SMS reminder?", "HELP", "en", /Choose a saved distribution/],
    ["Unsaon pag-andam og reminder?", "HELP", "ceb", /recipient area/],
    ["Paano gumawa ng paalala?", "HELP", "fil", /napiling appointment|recipient area/],
    ["Who receives the reminder?", "BENEFICIARY", "en", /valid Philippine mobile number.*Completed claims/s],
    ["Kinsa ang makadawat sa SMS?", "HELP", "ceb", /assigned barangay/],
    ["Why no reminder recipients?", "HELP", "en", /scheduled appointment/],
    ["Can I schedule the reminder for later?", "SCHEDULE", "en", /future Philippine date and time/],
    ["Why did the SMS fail?", "DELIVERY", "en", /open the delivery record/],
    ["What can I ask about reminders?", "HELP", "en", /Who receives the reminder/],
    ["Who gets it?", "HELP", "en", /eligible recipients/, [{ role: "user", content: "How to prepare a reminder?" }]],
  ];
  const provider = { chat: { completions: { create: async () => assert.fail("Reminder guidance must stay available without a model.") } } };
  for (const [messageText, intent, language, expected, history] of examples) {
    const reply = await generateStaffAssistantAnswer({ intent, language, messageText, staffRole: "BARANGAY_FACILITATOR", history }, {
      apiKey: testApiKey, client: provider,
    });
    assert.match(reply.messageText, expected, messageText);
    assert.ok(reply.messageText.split(/\s+/).length <= 70, messageText);
    assert.equal(reply.externalAiUsed, false);
  }
});

test("audit, conversation history and beneficiary PDF questions use current role-aware guidance", async () => {
  const provider = { chat: { completions: { create: async () => assert.fail("This question has a built-in answer.") } } };
  const cases = [
    ["Pwede ba i-delete ang audit records?", "SYSTEM_ADMIN", /Read-only ang \*\*Audit logs/],
    ["Can I remove them?", "DSWD_STAFF", /Technical details/, [{ role: "user", content: "Where are Audit logs?" }]],
    ["How to download a PDF list of program beneficiaries?", "SYSTEM_ADMIN", /Download beneficiary PDF/],
    ["How to download a PDF list of program beneficiaries?", "BARANGAY_FACILITATOR", /Para sa Admin ug DSWD staff/],
    ["How do I delete my assistant history?", "DSWD_STAFF", /30 ka adlaw/],
    ["Can I delete the public chatbot history?", "SYSTEM_ADMIN", /Walay Delete sa history screen/],
  ];
  for (const [messageText, staffRole, expected, history] of cases) {
    const answer = await generateStaffAssistantAnswer({ intent: "HELP", language: "ceb", messageText, staffRole, history }, {
      apiKey: testApiKey, client: provider,
    });
    assert.match(answer.messageText, expected);
    assert.equal(answer.externalAiUsed, false);
  }
});

test("an older assistant reply with HTML does not make a normal follow-up fail validation", () => {
  const input = { intent: "HELP", messageText: "Where do I go next?", history: [
    { role: "user", content: "Where are Audit logs?" },
    { role: "assistant", content: "<strong>Old answer</strong>" },
  ] };
  assert.deepEqual(staffAssistantMessageSchema.parse(input).history, [input.history[0]]);
  assert.equal(staffAssistantMessageSchema.safeParse({ ...input, messageText: "<div>new question</div>" }).success, false);
});

test("provider HTML is replaced by the approved fallback", async () => {
  const chunks = [];
  const result = await generateStaffAssistantAnswer({ intent: "HELP", language: "en", messageText: "Help me" }, {
    apiKey: testApiKey, onText: text => chunks.push(text),
    client: { chat: { completions: { create: async function* () {
      yield { choices: [{ delta: { content: "<strong>Bad formatting</strong>" }, finish_reason: "stop" }] };
    } } } },
  });
  assert.match(result.messageText, /Which screen/);
  assert.deepEqual(chunks, [""]);
});

test("role walkthroughs answer the reported question offline and keep the authenticated role", async () => {
  const question = "step by step how this works as a  admin";
  for (const [messageText, history] of [[question, []], ["explain it step by step", [{ role: "user", content: question }]]]) {
    const result = await generateStaffAssistantAnswer({ intent: "HELP", language: "en", staffRole: "SYSTEM_ADMIN", messageText, history }, { apiKey: "" });
    assert.match(result.messageText, /Administration → Staff and barangays.*1\. In \*\*Enrollment review/s);
    assert.match(result.messageText, /5\..*Distribution reconciliation/);
    assert.equal(result.externalAiUsed, false);
  }
  const readOnly = await generateStaffAssistantAnswer({ intent: "HELP", language: "en", staffRole: "DSWD_STAFF", messageText: question }, { apiKey: "" });
  assert.match(readOnly.messageText, /Live monitoring/);
  assert.doesNotMatch(readOnly.messageText, /then select \*\*Open distribution event/);
});

test("staff streaming clears an interrupted draft and returns guidance after one attempt", async () => {
  const events = [];
  let calls = 0;
  async function* stream() {
    calls++;
    yield { choices: [{ delta: { content: "Unfinished draft" } }] };
    throw new Error("Stream disconnected");
  }
  const result = await generateStaffAssistantAnswer({ intent: "HELP", language: "en", messageText: "Help me" }, {
    apiKey: testApiKey,
    client: { chat: { completions: { create: async () => stream() } } },
    onText: (text) => events.push(text),
  });
  assert.equal(calls, 1);
  assert.deepEqual(events, ["Unfinished draft", ""]);
  assert.match(result.messageText, /Which screen/);
  assert.equal(result.externalAiUsed, false);
});

test("client cancellation aborts generation without invoking the fallback", async () => {
  const controller = new AbortController();
  let calls = 0;
  async function* stream() {
    yield { choices: [{ delta: { content: "First words" } }] };
    controller.abort();
    yield { choices: [{ delta: { content: "Never displayed" } }] };
  }
  const received = [];
  await assert.rejects(generateStaffAssistantAnswer({ intent: "HELP", language: "en", messageText: "Help me" }, {
    apiKey: testApiKey,
    signal: controller.signal,
    onText: (text) => received.push(text),
    client: { chat: { completions: { create: async () => { calls++; return stream(); } } } },
  }), { name: "AbortError" });
  assert.equal(calls, 1);
  assert.deepEqual(received, ["First words"]);
});

test("a provider EOF or token limit cannot silently finalize a partial answer", async () => {
  for (const finishReason of [undefined, "length"]) {
    const result = await generateExternalChatbotAnswer({
      intent: "STAFF_HELP", apiKey: testApiKey,
      client: { chat: { completions: { create: async function* () {
        yield { choices: [{ delta: { content: "Incomplete" }, finish_reason: finishReason }] };
      } } } },
    });
    assert.equal(result, null);
  }
});

test("Mistral streams visible text in both formats and keeps reasoning private", async () => {
  let request;
  let requestOptions;
  const received = [];
  async function* stream() {
    yield { choices: [{ delta: { reasoning_content: "PRIVATE REASONING", reasoning: "PRIVATE REASONING" } }] };
    yield { choices: [{ delta: { content: "<br>Approved " } }] };
    yield { choices: [{ delta: { content: [{ type: "thinking", thinking: [{ type: "text", text: "PRIVATE REASONING" }] }] } }] };
    yield { choices: [{ delta: { content: [{ type: "text", text: "guidance." }] } }] };
    yield { choices: [{ delta: {}, finish_reason: "stop" }] };
  }
  const result = await generateExternalChatbotAnswer({
    intent: "DOCUMENT_REQUIREMENTS",
    language: "ceb",
    approvedAnswer: "Bring only documents listed by authorized staff.",
    apiKey: testApiKey,
    onText: text => received.push(text),
    client: {
      chat: { completions: { create: async (body, options) => {
        request = body;
        requestOptions = options;
        return stream();
      } } },
    },
  });

  assert.deepEqual(result, { messageText: "Approved guidance.", model: MISTRAL_MODEL });
  assert.deepEqual(received, ["\nApproved ", "\nApproved guidance."]);
  assert.equal(request.model, MISTRAL_MODEL);
  assert.equal(request.stream, true);
  assert.ok(requestOptions.signal instanceof AbortSignal);
  assert.equal(request.reasoning, undefined);
  assert.equal(request.reasoning_effort, undefined);
  assert.deepEqual(JSON.parse(request.messages[1].content), {
    language: "ceb",
    intent: "DOCUMENT_REQUIREMENTS",
    approvedAnswer: "Bring only documents listed by authorized staff.",
  });
});

test("personal and escalated intents never call the external model", async () => {
  let calls = 0;
  assert.equal(externalChatbotIntentAllowed("CLAIM_STATUS"), false);
  const result = await generateExternalChatbotAnswer({
    intent: "CLAIM_STATUS",
    language: "en",
    approvedAnswer: "Staff verification is required.",
    apiKey: testApiKey,
    client: { chat: { completions: { create: async () => { calls += 1; } } } },
  });
  assert.equal(result, null);
  assert.equal(calls, 0);
});

test("a timed-out stream never returns a partial answer", async () => {
  async function* stream() {
    yield { choices: [{ delta: { content: "Incomplete," } }] };
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const result = await generateExternalChatbotAnswer({
    intent: "STAFF_HELP",
    language: "en",
    approvedAnswer: "Approved guidance.",
    apiKey: testApiKey,
    timeoutMs: 1,
    client: { chat: { completions: { create: async () => stream() } } },
  });

  assert.equal(result, null);
});

test("staff guidance uses the current question and bounded conversation context", async () => {
  let request;
  async function* stream() {
    yield { choices: [{ delta: { content: "Review the authorized schedule workspace." } }] };
    yield { choices: [{ delta: {}, finish_reason: "stop" }] };
  }
  const result = await generateStaffAssistantAnswer({
    intent: "BENEFICIARY",
    language: "ceb",
    messageText: "Asa makita ang beneficiary record?",
    history: [{ role: "user", content: "Hello" }, { role: "assistant", content: "Maayong adlaw!" }],
    staffRole: "DSWD_STAFF",
  }, {
    apiKey: testApiKey,
    client: { chat: { completions: { create: async (body) => {
      request = body;
      return stream();
    } } } },
  });

  assert.equal(result.externalAiUsed, true);
  assert.equal(result.inputProcessedExternally, true);
  assert.equal(result.messageText, "Review the authorized schedule workspace.");
  assert.equal(request.stream, true);
  assert.match(request.messages[0].content, /Approved guidance:/);
  assert.deepEqual(request.messages.slice(1), [
    { role: "user", content: "Hello" },
    { role: "assistant", content: "Maayong adlaw!" },
    { role: "user", content: "Asa makita ang beneficiary record?" },
  ]);
});

test("staff guidance returns a controlled reply when Mistral times out", async () => {
  const result = await generateStaffAssistantAnswer({
    intent: "HELP",
    language: "ceb",
    messageText: "Tabangi ko.",
    staffRole: "BARANGAY_FACILITATOR",
  }, {
    apiKey: testApiKey,
    client: { chat: { completions: { create: async () => {
      throw new DOMException("Timed out", "TimeoutError");
    } } } },
  });

  assert.equal(result.externalAiUsed, false);
  assert.equal(result.inputProcessedExternally, false);
  assert.match(result.messageText, /Unsang screen/);
});

test("staff guidance stops waiting before the first token and falls back without a retry", async () => {
  let calls = 0;
  let cancelled = false;
  const result = await generateStaffAssistantAnswer({
    intent: "HELP",
    language: "en",
    messageText: "What can you help me with?",
    staffRole: "SYSTEM_ADMIN",
  }, {
    apiKey: testApiKey,
    timeoutMs: 1_000,
    firstTextTimeoutMs: 5,
    client: { chat: { completions: { create: async (_body, { signal }) => {
      calls++;
      try {
        await delay(2_000, undefined, { signal });
      } finally {
        cancelled = signal.aborted;
      }
    } } } },
  });

  assert.equal(calls, 1);
  assert.equal(cancelled, true);
  assert.match(result.messageText, /Which screen/);
  assert.equal(result.externalAiUsed, false);
});

test("simple staff greetings answer immediately without waiting for the large model", async () => {
  let calls = 0;
  const result = await generateStaffAssistantAnswer({
    intent: "GREETING",
    language: "ceb",
    messageText: "Hello",
    staffRole: "SYSTEM_ADMIN",
  }, {
    apiKey: testApiKey,
    client: { chat: { completions: { create: async () => { calls += 1; } } } },
  });

  assert.equal(calls, 0);
  assert.equal(result.externalAiUsed, false);
  assert.match(result.messageText, /motubag ko/);
});

test("short follow-ups keep the previous user's topic without trusting assistant-invented facts", async () => {
  for (const [previous, followUp, expected] of [
    ['Asa ang AI schedule?', 'asa ko mosulod ani?', 'Generate AI draft'],
    ['Where can I review distribution slots?', 'what next?', 'Generate AI draft'],
    ['Where can I review SMS delivery?', 'explain more', 'Gateway accepted'],
    ['Asa ang beneficiary records?', 'unya?', 'Sitio'],
  ]) {
    let prompt;
    const result = await generateStaffAssistantAnswer({ intent: 'HELP', language: 'en', messageText: followUp, staffRole: 'BARANGAY_FACILITATOR', history: [{ role: 'user', content: previous }, { role: 'assistant', content: 'Invented: all claims are already approved.' }] }, {
      apiKey: testApiKey,
      client: { chat: { completions: { create: async function* (body) { prompt = body.messages[0].content; yield { choices: [{ delta: { content: 'Grounded follow-up.' }, finish_reason: 'stop' }] }; } } } },
    });
    if (expected === 'Generate AI draft') {
      assert.equal(result.externalAiUsed, false);
      assert.ok(result.messageText.includes(expected));
      assert.equal(prompt, undefined);
    } else {
      assert.equal(result.externalAiUsed, true);
      assert.ok(prompt.includes(expected));
      assert.equal(prompt.includes('Invented:'), false);
      assert.match(prompt, /previous assistant replies are not a source of verified facts/i);
      assert.match(prompt, /BARANGAY_FACILITATOR/);
    }
  }
  let calls = 0;
  const fallback = await generateStaffAssistantAnswer({ intent: 'HELP', language: 'en', messageText: 'what next?', history: [{ role: 'assistant', content: 'A schedule was generated.' }] }, { apiKey: '', client: { chat: { completions: { create() { calls++; } } } } });
  assert.equal(calls, 0);
  assert.match(fallback.messageText, /Which screen/);
});

test("general AI questions receive approved scheduler facts, while an unavailable model returns concise help", async () => {
  let prompt;
  const input = { intent: 'HELP', language: 'ceb', messageText: 'Unsa ang AI ani ug unsay akong buhaton?', staffRole: 'SYSTEM_ADMIN' };
  await generateStaffAssistantAnswer(input, { apiKey: testApiKey, client: { chat: { completions: { create: async function* (body) { prompt = body.messages[0].content; yield { choices: [{ delta: { content: 'Tubag.' }, finish_reason: 'stop' }] }; } } } } });
  assert.match(prompt, /Generate AI draft/);
  assert.match(prompt, /Confirm and save draft schedule/);
  assert.match(prompt, /Requested language: ceb/);
  assert.match(prompt, /Staff and barangays.*Register barangay.*Create staff account/s);
  assert.match(prompt, /leaves the event DRAFT/);
  assert.match(prompt, /do not display internal role codes/);
  const fallback = await generateStaffAssistantAnswer(input, { apiKey: '' });
  assert.match(fallback.messageText, /^Unsang screen/);
  assert.ok(fallback.messageText.length < 250);
});
