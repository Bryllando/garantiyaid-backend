import { normalizeChatbotText } from "./chatbot.intent.js";

const reminderTopic = /\b(?:reminders?|pahibalo|pahinumdom|paalala)\b/;
const smsDeliveryTerms = /\b(?:delivery|status|queue|queued|send|sent|fail|failed|recipients?)\b/;
const recipientTopic = /\b(?:preview|review|eligible|excluded|select|choose|valid|zero|no|walay|kinsa|sino)\b.{0,35}\b(?:recipients?|makadawat|makatatanggap)\b/;
const followUp = /^(?:who (?:gets|receives) it|can i (?:edit|schedule) it(?: for later)?|why (?:are there )?no recipients|kinsa ang makadawat|sino ang makatatanggap|what next|unsa(?:y| ang)? sunod|ano ang susunod)$/;

const replies = {
  prepare: {
    en: "1. In **Staff Assistant**, select **Prepare a reminder**. Choose a saved distribution and recipient area.\n2. Check the SMS text and pick **Queue now** or **Schedule**. Choose **Match records and preview**, then **Preview recipients and message**.\n3. Check the recipients and message, tick the review checkbox, then choose **Confirm and queue**.",
    fil: "1. Sa **Staff Assistant**, piliin ang **Prepare a reminder**, ang saved distribution at ang recipient area.\n2. Suriin ang SMS at piliin ang **Queue now** o **Schedule**. Piliin ang **Match records and preview**, tapos **Preview recipients and message**.\n3. Suriin ang recipients at mensahe, i-check ang review box, at piliin ang **Confirm and queue**.",
    ceb: "1. Sa **Staff Assistant**, pilia ang **Prepare a reminder**, ang saved distribution ug recipient area.\n2. Susiha ang SMS ug pilia ang **Queue now** o **Schedule**. Pilia ang **Match records and preview**, dayon **Preview recipients and message**.\n3. I-review ang recipients ug mensahe, i-check ang review box, dayon **Confirm and queue**.",
  },
  recipients: {
    en: "**Preview recipients and message** shows eligible recipients and exclusions. A recipient needs an active record, a scheduled appointment in the selected area, and a valid Philippine mobile number. Completed claims are excluded. Barangay Facilitators can review recipients only in their assigned barangay.",
    fil: "Sa **Preview recipients and message**, makikita ang kasama at excluded. Kailangan ng active record, appointment sa napiling area, at valid Philippine mobile number. Excluded ang completed claims. Para sa Barangay Facilitator, sakop lang ang assigned barangay.",
    ceb: "Ang **Preview recipients and message** mopakita sa apil ug excluded. Kinahanglan og active record, appointment sa napiling area, ug valid Philippine mobile number. Excluded ang completed claims. Ang Barangay Facilitator limitado sa iyang assigned barangay.",
  },
  timing: {
    en: "Use **Edit reminder** in the preview to change the area, SMS, or timing. **Queue now** starts after confirmation. With **Schedule**, pick a future Philippine date and time before every selected appointment. Preview again before confirming.",
    fil: "Gamitin ang **Edit reminder** sa preview para baguhin ang area, SMS, o timing. Magsisimula ang **Queue now** pagkatapos ng confirmation. Sa **Schedule**, pumili ng future date at time (PHT) bago ang lahat ng napiling appointment. I-preview ulit bago kumpirmahin.",
    ceb: "Gamita ang **Edit reminder** sa preview aron usbon ang area, SMS, o timing. Ang **Queue now** magsugod human sa confirmation. Sa **Schedule**, pili og umaabot nga oras (PHT) nga mas sayo sa tanang napiling appointment. I-preview pag-usab una mokumpirma.",
  },
  delivery: {
    en: "Check the reminder in **SMS delivery**. **Queued** means it is waiting. Gateway acceptance is separate from arrival on the phone. If it failed, open the delivery record to check the error. A simulated reminder sends no real SMS.",
    fil: "Tingnan ang reminder sa **SMS delivery**. Naghihintay pa ang **Queued**. Hiwalay ang gateway acceptance sa pagdating sa phone. Kapag failed, buksan ang delivery record para makita ang error. Walang totoong SMS sa simulation.",
    ceb: "Susiha ang reminder sa **SMS delivery**. Ang **Queued** naghulat pa. Lahi ang gateway acceptance sa pag-abot sa phone. Kung failed, ablihi ang delivery record aron makita ang error. Walay tinuod nga SMS sa simulation.",
  },
  examples: {
    en: "Try **How do I prepare a reminder?**, **Who receives the reminder?**, **Can I schedule the reminder for later?**, or **Why did the SMS fail?** Type **Prepare an SMS reminder** to start a draft.",
    fil: "Subukan ang **Paano gumawa ng paalala?**, **Sino ang makatatanggap ng SMS?**, **Puwede bang i-schedule ang reminder?**, o **Bakit failed ang SMS?** I-type ang **Prepare an SMS reminder** para magsimula ng draft.",
    ceb: "Sulayi ang **Unsaon pag-andam og reminder?**, **Kinsa ang makadawat sa SMS?**, **Pwede ba i-schedule ang reminder?**, o **Ngano failed ang SMS?** I-type ang **Prepare an SMS reminder** aron magsugod og draft.",
  },
};

export function staffReminderGuidance({ intent, language, messageText, history = [] }) {
  const question = normalizeChatbotText(messageText).replace(/\b(?:remider|remminder|remindr)s?\b/g, "reminder");
  if (intent === "MOBILE" || /\b(?:push|in app) notifications?\b/.test(question) || /\b(?:diagram|flow|daloy)\b/.test(question)) return;
  const previousQuestion = history.findLast(turn => turn.role === "user")?.content ?? "";
  const followsReminder = followUp.test(question) && reminderTopic.test(normalizeChatbotText(previousQuestion));
  const smsDelivery = /\bsms\b/.test(question) && smsDeliveryTerms.test(question);
  if (!reminderTopic.test(question) && !smsDelivery && !recipientTopic.test(question) && !followsReminder) return;

  let topic = "prepare";
  if (/\b(?:examples?|sample (?:questions?|prompts?)|what can i ask|unsay pwede ipangutana)\b/.test(question)) topic = "examples";
  else if (/\b(?:status|fail|failed|failure|sent|queued|delivered|accepted|wala na(?:abot|dawat|padala))\b/.test(question)) topic = "delivery";
  else if (recipientTopic.test(question) || /\b(?:recipients?|who (?:gets|receives)|kinsa|sino|makadawat|makatatanggap)\b/.test(question)) topic = "recipients";
  else if (/\b(?:edit|change|schedule it|i schedule|schedule (?:the|a|an) (?:sms )?(?:reminder|paalala)|later|queue now|what time|kanus a|kailan)\b/.test(question)) topic = "timing";
  return replies[topic][language] ?? replies[topic].en;
}
