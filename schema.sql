-- ============================================================================
-- SCHEMA DATABASE SUPABASE / POSTGRESQL — GESTIONE CAMBI TURNO DA WHATSAPP
-- ============================================================================

CREATE TABLE IF NOT EXISTS employees (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name TEXT NOT NULL,
  whatsapp_phone TEXT UNIQUE NOT NULL, -- es. "393401234567"
  role TEXT DEFAULT 'staff',
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS shifts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  shift_date DATE NOT NULL,
  slot_name TEXT NOT NULL, -- es. 'Mattina (08:00-14:00)', 'Pomeriggio (14:00-20:00)'
  updated_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE(employee_id, shift_date, slot_name)
);

CREATE TABLE IF NOT EXISTS swap_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id TEXT NOT NULL,
  shift_id UUID NOT NULL REFERENCES shifts(id) ON DELETE CASCADE,
  requester_id UUID NOT NULL REFERENCES employees(id),
  accepter_id UUID REFERENCES employees(id),
  whatsapp_request_msg_id TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED')),
  created_at TIMESTAMPTZ DEFAULT now(),
  resolved_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS group_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id TEXT NOT NULL,
  whatsapp_msg_id TEXT UNIQUE NOT NULL,
  quoted_msg_id TEXT,
  sender_phone TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now()
);

ALTER PUBLICATION supabase_realtime ADD TABLE shifts;

ALTER TABLE shifts ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Lettura turni pubblica per Web App" ON shifts FOR SELECT USING (true);

ALTER TABLE employees ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Lettura nomi team pubblica per Web App" ON employees FOR SELECT USING (true);
