const express = require('express');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.use(express.json());

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const WHAPI_TOKEN = process.env.WHAPI_TOKEN;
const ALLOWED_GROUP_ID = process.env.WHATSAPP_GROUP_ID || '';
const APP_URL = process.env.APP_URL || 'https://turni-team.vercel.app';

// Endpoint di verifica stato server
app.get('/', (req, res) => {
  res.status(200).send('Server Turni AI attivo');
});

async function sendWhatsAppGroupMessage(chatId, text) {
  if (!WHAPI_TOKEN || WHAPI_TOKEN === 'in_attesa') return;
  await fetch('https://gate.whapi.cloud/messages/text', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${WHAPI_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ to: chatId, body: text })
  });
}

async function analyzeMessageWithGemini(messageText, senderName, employees, shifts) {
  const today = new Date().toISOString().split('T')[0];
  const prompt = `Sei l'assistente automatico dei turni di un team di 30 persone. Oggi è ${today}.
Dipendenti registrati: ${JSON.stringify(employees)}
Turni programmati: ${JSON.stringify(shifts)}

Messaggio nel gruppo inviato da "${senderName}": "${messageText}"

Analizza se il messaggio riguarda un cambio turno, una sostituzione o uno scambio reciproco di turni.
Rispondi SOLO con un oggetto JSON valido (senza markdown) con questa struttura:
{
  "is_shift_swap": true oppure false,
  "updates": [
    {
      "shift_id": "id esatto del turno da aggiornare",
      "new_employee_id": "id esatto del dipendente che subentra"
    }
  ],
  "reply": "breve conferma in italiano dei turni aggiornati se i dati sono completi, oppure domanda di chiarimento se mancano data o sostituto, oppure stringa vuota se is_shift_swap è false"
}`;

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json' }
      })
    }
  );

  const data = await response.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '{"is_shift_swap":false,"updates":[]}';
  return JSON.parse(rawText);
}

app.post('/webhook/whatsapp', async (req, res) => {
  res.sendStatus(200);

  try {
    const messages = req.body?.messages || [];
    for (const msg of messages) {
      const text = msg.text?.body;
      if (!text) continue;

      // Evita loop infiniti ignorando i messaggi inviati dal bot via API,
      // ma elabora regolarmente i messaggi scritti dal tuo telefono (source: mobile/web)
      if (msg.source === 'api' || text.includes('📅 Turni aggiornati:')) continue;

      // Elabora solo messaggi provenienti da gruppi WhatsApp (@g.us)
      if (!msg.chat_id || !msg.chat_id.endsWith('@g.us')) continue;

      console.log(`Messaggio dal gruppo ${msg.chat_id} | Da: ${msg.from_name || 'Tu'} | Testo: ${text}`);

      // Se hai impostato WHATSAPP_GROUP_ID, ignora qualsiasi altro gruppo
      if (ALLOWED_GROUP_ID && msg.chat_id !== ALLOWED_GROUP_ID) continue;

      const senderName = msg.from_name || (msg.from_me ? 'Amministratore' : msg.from || 'Collega');

      await supabase.from('group_messages').insert({
        sender_name: senderName,
        sender_phone: msg.from || '',
        message_text: text
      });

      const { data: employees } = await supabase.from('employees').select('*');
      const { data: shifts } = await supabase.from('shifts').select('*');

      const decision = await analyzeMessageWithGemini(
        text,
        senderName,
        employees || [],
        shifts || []
      );

      if (!decision.is_shift_swap) continue;

      if (Array.isArray(decision.updates) && decision.updates.length > 0) {
        for (const item of decision.updates) {
          if (item.shift_id && item.new_employee_id) {
            await supabase
              .from('shifts')
              .update({ employee_id: item.new_employee_id })
              .eq('id', item.shift_id);

            await supabase.from('swap_requests').insert({
              shift_id: item.shift_id,
              status: 'approved',
              raw_message: text
            });
          }
        }
      }

      if (decision.reply) {
        await sendWhatsAppGroupMessage(
          msg.chat_id,
          `${decision.reply}\n📅 Turni aggiornati: ${APP_URL}`
        );
      }
    }
  } catch (err) {
    console.error('Errore elaborazione webhook:', err);
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server in ascolto sulla porta ${PORT}`));
