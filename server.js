import express from "express";
import { createClient } from "@supabase/supabase-js";
import { GoogleGenAI, Type } from "@google/genai";
import * as XLSX from "xlsx";

const app = express();
app.use(express.json({ limit: "25mb" }));

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

const WHAPI_TOKEN = process.env.WHAPI_TOKEN;
const WHATSAPP_GROUP_ID = process.env.WHATSAPP_GROUP_ID;
const WEB_APP_URL = process.env.WEB_APP_URL || "https://turni-team.vercel.app";

// Evita elaborazioni doppie sullo stesso messaggio
const processedMessages = new Set();

app.get("/", (req, res) => {
  res.status(200).send("Server Turni WhatsApp attivo");
});

async function sendWhatsAppMessage(chatId, text) {
  const bodyText = text.startsWith("🤖") ? text : `🤖 ${text}`;
  const response = await fetch("https://gate.whapi.cloud/messages/text", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${WHAPI_TOKEN}`,
    },
    body: JSON.stringify({
      to: chatId,
      body: bodyText,
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    console.error("Errore invio WhatsApp:", errText);
  }
}

async function downloadWhapiMedia(mediaObj) {
  if (mediaObj?.link) {
    const res = await fetch(mediaObj.link);
    if (res.ok) {
      const arrayBuffer = await res.arrayBuffer();
      return Buffer.from(arrayBuffer);
    }
  }

  if (mediaObj?.id) {
    const res = await fetch(`https://gate.whapi.cloud/media/${mediaObj.id}`, {
      headers: {
        Authorization: `Bearer ${WHAPI_TOKEN}`,
      },
    });
    if (res.ok) {
      const arrayBuffer = await res.arrayBuffer();
      return Buffer.from(arrayBuffer);
    }
  }

  throw new Error("Impossibile scaricare il file da Whapi.Cloud");
}

async function handleScheduleFile(chatId, mediaObj, fileType) {
  const { data: employees, error: empError } = await supabase
    .from("employees")
    .select("id, name");

  if (empError) throw empError;

  const buffer = await downloadWhapiMedia(mediaObj);
  const mimeType =
    mediaObj.mime_type ||
    (fileType === "image" ? "image/jpeg" : "application/pdf");
  const filename = mediaObj.filename || "";

  const isSpreadsheet =
    mimeType.includes("spreadsheet") ||
    mimeType.includes("excel") ||
    mimeType === "text/csv" ||
    /\.(xlsx|xls|csv)$/i.test(filename);

  const todayIso = new Date().toISOString().split("T")[0];
  const employeeListText = employees
    .map((e) => `- ${e.name} (id: ${e.id})`)
    .join("\n");

  const baseInstructions = `
Sei un assistente che estrae i turni di lavoro da documenti aziendali.
Data odierna di riferimento: ${todayIso}.
Elenco dipendenti registrati nel database:
${employeeListText}

Regole di estrazione:
1. Associa ogni turno al nome esatto del dipendente presente nell'elenco qui sopra. Se un nome nel file non esiste nell'elenco, riporta comunque il nome letto dal file.
2. Ignora righe di riposo, ferie o assenze (es. "R", "RIP", "FERIE", "OFF") a meno che non indichino un orario di lavoro effettivo.
3. Converti tutte le date nel formato YYYY-MM-DD (deducendo anno e mese dal titolo del foglio o dalla data odierna se nel foglio compare solo il numero del giorno).
4. Converti gli orari nel formato HH:MM a 24 ore (es. "08:00", "14:30"). Se nel foglio c'è solo una sigla turno senza ore, usa orari standard coerenti con il documento.
`;

  let contents;
  if (isSpreadsheet) {
    const workbook = XLSX.read(buffer, { type: "buffer" });
    const sheetsText = workbook.SheetNames.map((sheetName) => {
      const csv = XLSX.utils.sheet_to_csv(workbook.Sheets[sheetName]);
      return `=== Foglio: ${sheetName} ===\n${csv}`;
    }).join("\n\n");

    contents = `${baseInstructions}\n\nContenuto del foglio di calcolo:\n${sheetsText}`;
  } else {
    contents = [
      {
        inlineData: {
          mimeType,
          data: buffer.toString("base64"),
        },
      },
      baseInstructions,
    ];
  }

  const aiResponse = await ai.models.generateContent({
    model: "gemini-2.5-flash",
    contents,
    config: {
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          shifts: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                employee_name: { type: Type.STRING },
                date: { type: Type.STRING },
                start_time: { type: Type.STRING },
                end_time: { type: Type.STRING },
                shift_type: { type: Type.STRING },
              },
              required: ["employee_name", "date", "start_time", "end_time"],
            },
          },
        },
        required: ["shifts"],
      },
    },
  });

  const parsed = JSON.parse(aiResponse.text);
  const extractedShifts = parsed.shifts || [];

  if (extractedShifts.length === 0) {
    await sendWhatsAppMessage(
      chatId,
      "Ho analizzato il file ma non ho trovato turni lavorativi validi da caricare."
    );
    return;
  }

  const matchedRows = [];
  const unmatchedNames = new Set();

  for (const item of extractedShifts) {
    const normalizedTarget = item.employee_name.trim().toLowerCase();
    const emp = employees.find(
      (e) =>
        e.name.trim().toLowerCase() === normalizedTarget ||
        e.name.trim().toLowerCase().includes(normalizedTarget) ||
        normalizedTarget.includes(e.name.trim().toLowerCase())
    );

    if (!emp) {
      unmatchedNames.add(item.employee_name);
      continue;
    }

    matchedRows.push({
      employee_id: emp.id,
      date: item.date,
      start_time: item.start_time,
      end_time: item.end_time,
      shift_type: item.shift_type || "Turno",
    });
  }

  // Rimuove eventuali turni già presenti per gli stessi dipendenti nelle stesse date per evitare duplicati
  for (const row of matchedRows) {
    await supabase
      .from("shifts")
      .delete()
      .eq("employee_id", row.employee_id)
      .eq("date", row.date);
  }

  if (matchedRows.length > 0) {
    const { error: insertError } = await supabase
      .from("shifts")
      .insert(matchedRows);

    if (insertError) throw insertError;
  }

  const dates = matchedRows.map((r) => r.date).sort();
  const periodText =
    dates.length > 0
      ? `dal *${dates[0]}* al *${dates[dates.length - 1]}*`
      : "";

  let reply = `Ho letto il file e aggiornato *${matchedRows.length} turni* ${periodText} sull'app!\n📲 Controlla il calendario aggiornato: ${WEB_APP_URL}`;

  if (unmatchedNames.size > 0) {
    reply += `\n⚠️ Nomi non trovati in anagrafica (ignorati): ${Array.from(unmatchedNames).join(", ")}`;
  }

  await sendWhatsAppMessage(chatId, reply);
}

async function handleTextMessage(chatId, senderName, text) {
  const { data: employees } = await supabase
    .from("employees")
    .select("id, name");

  const { data: upcomingShifts } = await supabase
    .from("shifts")
    .select("id, employee_id, date, start_time, end_time, shift_type")
    .gte("date", new Date().toISOString().split("T")[0])
    .order("date", { ascending: true });

  const todayIso = new Date().toISOString().split("T")[0];
  const prompt = `
Analizza questo messaggio inviato nel gruppo turni di lavoro.
Data odierna: ${todayIso}.
Mittente WhatsApp: ${senderName}.
Messaggio: "${text}"

Dipendenti: ${JSON.stringify(employees || [])}
Turni futuri: ${JSON.stringify(upcomingShifts || [])}

Stabilisci se il messaggio richiede uno scambio o una sostituzione di turno.
Se NON riguarda un cambio turno, imposta is_shift_change = false.
Se riguarda un cambio turno:
- Individua shift_id da modificare e il nuovo employee_id che coprirà il turno.
- Se c'è uno scambio reciproco tra due turni, indica anche second_shift_id e second_new_employee_id.
`;

  const aiResponse = await ai.models.generateContent({
    model: "gemini-2.5-flash",
    contents: prompt,
    config: {
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          is_shift_change: { type: Type.BOOLEAN },
          shift_id: { type: Type.STRING },
          new_employee_id: { type: Type.STRING },
          second_shift_id: { type: Type.STRING },
          second_new_employee_id: { type: Type.STRING },
          confirmation_message: { type: Type.STRING },
        },
        required: ["is_shift_change"],
      },
    },
  });

  const decision = JSON.parse(aiResponse.text);
  if (!decision.is_shift_change || !decision.shift_id || !decision.new_employee_id) {
    return;
  }

  await supabase
    .from("shifts")
    .update({ employee_id: decision.new_employee_id })
    .eq("id", decision.shift_id);

  if (decision.second_shift_id && decision.second_new_employee_id) {
    await supabase
      .from("shifts")
      .update({ employee_id: decision.second_new_employee_id })
      .eq("id", decision.second_shift_id);
  }

  const msg =
    decision.confirmation_message ||
    "Turno aggiornato correttamente sul calendario!";
  await sendWhatsAppMessage(chatId, `${msg}\n📲 Vedi turni: ${WEB_APP_URL}`);
}

app.post("/webhook/whatsapp", async (req, res) => {
  res.sendStatus(200);

  try {
    const messages = req.body?.messages || [];
    for (const msg of messages) {
      if (!msg?.id || processedMessages.has(msg.id)) continue;
      processedMessages.add(msg.id);

      const chatId = msg.chat_id;
      console.log(`Messaggio dal gruppo ${chatId} | Tipo: ${msg.type}`);

      // Filtra solo il gruppo di lavoro configurato
      if (WHATSAPP_GROUP_ID && chatId !== WHATSAPP_GROUP_ID) continue;

      // Ignora le risposte automatiche del bot stesso
      const bodyText = msg.text?.body || "";
      if (bodyText.startsWith("🤖")) continue;

      if (msg.type === "document" && msg.document) {
        await handleScheduleFile(chatId, msg.document, "document");
      } else if (msg.type === "image" && msg.image) {
        await handleScheduleFile(chatId, msg.image, "image");
      } else if (msg.type === "text" && bodyText.trim()) {
        await handleTextMessage(chatId, msg.from_name || "Collega", bodyText);
      }
    }
  } catch (err) {
    console.error("Errore elaborazione webhook:", err);
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server in ascolto sulla porta ${PORT}`);
});
