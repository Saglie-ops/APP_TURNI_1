import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";
import { createClient } from "@supabase/supabase-js";
import { GoogleGenAI, Type } from "@google/genai";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

async function sendGroupWhatsAppMessage(groupId, text, replyToMsgId = null) {
  const payload = {
    messaging_product: "whatsapp",
    recipient_type: "group",
    to: groupId,
    type: "text",
    text: { body: text },
    ...(replyToMsgId ? { context: { message_id: replyToMsgId } } : {})
  };

  const res = await fetch(
    `https://graph.facebook.com/v26.0/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    }
  );

  if (!res.ok) {
    const err = await res.text();
    console.error("Errore invio WhatsApp:", err);
  }
}

const shiftIntentSchema = {
  type: Type.OBJECT,
  properties: {
    intent: {
      type: Type.STRING,
      enum: ["PROPOSE_SWAP", "ACCEPT_SWAP", "CANCEL_SWAP", "IGNORE"],
      description:
        "PROPOSE_SWAP se l'utente chiede di cedere/cambiare un proprio turno. ACCEPT_SWAP se accetta di coprire una richiesta aperta. CANCEL_SWAP se annulla la propria richiesta. IGNORE per normali messaggi di chat."
    },
    shift_id: {
      type: Type.STRING,
      description:
        "L'UUID esatto del turno coinvolto preso dalla lista dei turni forniti (vuoto se IGNORE)."
    },
    swap_request_id: {
      type: Type.STRING,
      description:
        "L'UUID della richiesta PENDING se l'intento è ACCEPT_SWAP o CANCEL_SWAP (vuoto se PROPOSE_SWAP o IGNORE)."
    },
    confidence: {
      type: Type.NUMBER,
      description: "Livello di sicurezza da 0.0 a 1.0"
    },
    reasoning: {
      type: Type.STRING,
      description: "Breve spiegazione logica della decisione"
    }
  },
  required: ["intent", "shift_id", "swap_request_id", "confidence", "reasoning"]
};

async function analyzeChatMessage({ currentMessage, recentMessages, upcomingShifts, pendingSwaps }) {
  const today = new Date().toISOString().split("T")[0];

  const prompt = `
Sei l'assistente automatico dei turni di lavoro. Oggi è ${today}.
Analizza l'ULTIMO MESSAGGIO inviato nel gruppo WhatsApp tenendo conto della cronologia recente, dei turni programmati e delle richieste di cambio già aperte.

REGOLE:
1. Se l'utente chiede chi può coprirlo o chiede un cambio per un giorno/fascia precisa, trova il SUO turno corrispondente in "upcomingShifts", imposta intent = "PROPOSE_SWAP" e inserisci il "shift_id".
2. Se l'utente si offre di coprire un collega (es. "lo faccio io", "ci sono io", "ok te lo prendo", oppure risponde citando un messaggio di richiesta), abbina la richiesta in "pendingSwaps", imposta intent = "ACCEPT_SWAP", inserisci "swap_request_id" e il relativo "shift_id". Non permettere mai a un utente di accettare una propria richiesta.
3. Se il messaggio non riguarda turni o è ambiguo (manca la data e non ci sono richieste aperte), imposta intent = "IGNORE".

ULTIMO MESSAGGIO DA ANALIZZARE:
${JSON.stringify(currentMessage)}

CRONOLOGIA RECENTE GRUPPO:
${JSON.stringify(recentMessages)}

RICHIESTE DI CAMBIO APERTE (PENDING):
${JSON.stringify(pendingSwaps)}

TURNI PROGRAMMATI PROSSIMI 14 GIORNI:
${JSON.stringify(upcomingShifts)}
`;

  const response = await ai.models.generateContent({
    model: process.env.GEMINI_MODEL || "gemini-3.8-flash",
    contents: prompt,
    config: {
      responseMimeType: "application/json",
      responseSchema: shiftIntentSchema,
      temperature: 0.1
    }
  });

  return JSON.parse(response.text);
}

async function processGroupMessage({ groupId, msgId, quotedMsgId, senderPhone, text }) {
  const { data: sender } = await supabase
    .from("employees")
    .select("*")
    .eq("whatsapp_phone", senderPhone)
    .single();

  if (!sender) return;

  await supabase.from("group_messages").insert({
    group_id: groupId,
    whatsapp_msg_id: msgId,
    quoted_msg_id: quotedMsgId,
    sender_phone: senderPhone,
    sender_name: sender.full_name,
    body: text
  });

  const [{ data: recentMessages }, { data: pendingSwaps }, { data: upcomingShifts }] =
    await Promise.all([
      supabase
        .from("group_messages")
        .select("whatsapp_msg_id, quoted_msg_id, sender_name, sender_phone, body, created_at")
        .eq("group_id", groupId)
        .order("created_at", { ascending: false })
        .limit(12),
      supabase
        .from("swap_requests")
        .select(`
          id, shift_id, whatsapp_request_msg_id, status,
          requester:employees!requester_id(id, full_name, whatsapp_phone),
          shift:shifts(id, shift_date, slot_name)
        `)
        .eq("group_id", groupId)
        .eq("status", "PENDING"),
      supabase
        .from("shifts")
        .select("id, shift_date, slot_name, employee:employees(id, full_name, whatsapp_phone)")
        .gte("shift_date", new Date().toISOString().split("T")[0])
        .order("shift_date", { ascending: true })
        .limit(60)
    ]);

  const decision = await analyzeChatMessage({
    currentMessage: {
      msgId,
      quotedMsgId,
      senderId: sender.id,
      senderName: sender.full_name,
      senderPhone,
      text
    },
    recentMessages: (recentMessages || []).reverse(),
    upcomingShifts: upcomingShifts || [],
    pendingSwaps: pendingSwaps || []
  });

  if (decision.intent === "IGNORE" || decision.confidence < 0.75) return;

  if (decision.intent === "PROPOSE_SWAP" && decision.shift_id) {
    const targetShift = upcomingShifts?.find((s) => s.id === decision.shift_id);
    if (!targetShift || targetShift.employee.id !== sender.id) return;

    const alreadyOpen = pendingSwaps?.some((p) => p.shift_id === targetShift.id);
    if (alreadyOpen) return;

    await supabase.from("swap_requests").insert({
      group_id: groupId,
      shift_id: targetShift.id,
      requester_id: sender.id,
      whatsapp_request_msg_id: msgId,
      status: "PENDING"
    });

    await sendGroupWhatsAppMessage(
      groupId,
      `📋 *Richiesta cambio turno registrata*\n• Chi: ${sender.full_name}\n• Turno: ${targetShift.shift_date} (${targetShift.slot_name})\n\nRispondi a questo messaggio con *"Lo prendo io"* per confermare il cambio.`,
      msgId
    );
  }

  if (decision.intent === "ACCEPT_SWAP" && decision.swap_request_id) {
    const swap = pendingSwaps?.find((p) => p.id === decision.swap_request_id);
    if (!swap || swap.requester.id === sender.id) return;

    const hasConflict = upcomingShifts?.some(
      (s) =>
        s.employee.id === sender.id &&
        s.shift_date === swap.shift.shift_date &&
        s.slot_name === swap.shift.slot_name
    );

    if (hasConflict) {
      await sendGroupWhatsAppMessage(
        groupId,
        `⚠️ ${sender.full_name}, non puoi coprire questo turno perché risulti già in servizio il ${swap.shift.shift_date} (${swap.shift.slot_name}).`,
        msgId
      );
      return;
    }

    const { error: shiftErr } = await supabase
      .from("shifts")
      .update({ employee_id: sender.id, updated_at: new Date().toISOString() })
      .eq("id", swap.shift.id)
      .eq("employee_id", swap.requester.id);

    if (shiftErr) return;

    await supabase
      .from("swap_requests")
      .update({
        accepter_id: sender.id,
        status: "APPROVED",
        resolved_at: new Date().toISOString()
      })
      .eq("id", swap.id);

    await sendGroupWhatsAppMessage(
      groupId,
      `✅ *Cambio turno confermato e aggiornato nell'app!*\n• Data: ${swap.shift.shift_date} (${swap.shift.slot_name})\n• Esce: ${swap.requester.full_name}\n• Entra: ${sender.full_name}`,
      msgId
    );
  }

  if (decision.intent === "CANCEL_SWAP" && decision.swap_request_id) {
    const swap = pendingSwaps?.find((p) => p.id === decision.swap_request_id);
    if (!swap || swap.requester.id !== sender.id) return;

    await supabase
      .from("swap_requests")
      .update({ status: "CANCELLED", resolved_at: new Date().toISOString() })
      .eq("id", swap.id);

    await sendGroupWhatsAppMessage(
      groupId,
      `❌ Richiesta di cambio per il ${swap.shift.shift_date} (${swap.shift.slot_name}) annullata da ${sender.full_name}.`,
      msgId
    );
  }
}

app.get("/webhook/whatsapp", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === process.env.WHATSAPP_VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

app.post("/webhook/whatsapp", async (req, res) => {
  res.sendStatus(200);

  try {
    const value = req.body?.entry?.[0]?.changes?.[0]?.value;
    const message = value?.messages?.[0];

    if (!message || message.type !== "text" || !message.group_id) return;

    await processGroupMessage({
      groupId: message.group_id,
      msgId: message.id,
      quotedMsgId: message.context?.id || null,
      senderPhone: message.from,
      text: message.text.body
    });
  } catch (error) {
    console.error("Errore elaborazione webhook:", error);
  }
});

app.listen(process.env.PORT || 3000, () => {
  console.log("Server Turni WhatsApp attivo sulla porta", process.env.PORT || 3000);
});
