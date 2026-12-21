-- Direktanmeldung → Konto: die Person wünscht sich auf ihrer Ticketseite ein
-- Konto, entweder per Mail mit dem Konvertierungslink (method 'email') oder
-- per Kontaktaufnahme durch die Orga über den angegebenen Weg ('contact').
-- privacy_accepted_at hält die Zustimmung zur Datenschutzerklärung fest.
-- handled_at: Konvertierungslink erzeugt (automatisch bei 'email', bei
-- 'contact' sobald die Orga den Link erzeugt).
CREATE TABLE guest_account_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  method text NOT NULL CHECK (method IN ('email', 'contact')),
  contact text,
  privacy_accepted_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  handled_at timestamptz,
  CHECK (method <> 'contact' OR coalesce(contact, '') <> '')
);
CREATE INDEX guest_account_requests_open_idx ON guest_account_requests (user_id) WHERE handled_at IS NULL;
