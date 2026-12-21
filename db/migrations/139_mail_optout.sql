-- Widerspruch gegen Rundmails (DSGVO Art. 21): je E-Mail-Adresse ein persönlicher Abmelde-Token,
-- der in jeder Rundmail als Link steht. opted_out_at gesetzt = diese Adresse bekommt keine Rundmails mehr.
-- Notwendige System-Mails (Passwort, Zahlung, Ticket) sind davon nicht betroffen.
CREATE TABLE mail_optouts (
  email text PRIMARY KEY,
  token text NOT NULL UNIQUE,
  opted_out_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
