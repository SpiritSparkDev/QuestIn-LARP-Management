-- Mitglieder list: which of the three counters (all accounts / registered / confirmed) is
-- shown as "the" member count. Accounts without any registration (stale or broken sign-ups)
-- only count in 'all'.
ALTER TABLE app_settings ADD COLUMN member_count_mode text NOT NULL DEFAULT 'all'
  CHECK (member_count_mode IN ('all', 'registered', 'paid'));
