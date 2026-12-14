ALTER TABLE users
  ADD COLUMN keyboard_shortcuts boolean NOT NULL DEFAULT true,
  ADD COLUMN increased_contrast boolean NOT NULL DEFAULT false;
