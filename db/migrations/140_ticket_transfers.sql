-- Add-on "Ticketweitergabe" (off by default): a participant hands their registration (including the payment) to another account by
-- a one-time code. One open code per person and event; a redeemed row stays as history (code cleared), so
-- a payment that arrives late for the old holder still finds the ticket (backend/ticketTransfers/holder.js).
CREATE TABLE ticket_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  from_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  code text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  redeemed_at timestamptz,
  CHECK ((redeemed_at IS NULL) = (code IS NOT NULL)),
  CHECK ((redeemed_at IS NULL) = (to_user_id IS NULL))
);
ALTER TABLE app_settings ADD COLUMN ticket_transfer_enabled boolean NOT NULL DEFAULT false;

CREATE UNIQUE INDEX ticket_transfers_open_idx ON ticket_transfers (event_id, from_user_id) WHERE redeemed_at IS NULL;
CREATE INDEX ticket_transfers_from_idx ON ticket_transfers (event_id, from_user_id, redeemed_at);
