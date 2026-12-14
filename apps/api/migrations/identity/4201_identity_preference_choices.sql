ALTER TABLE users ADD COLUMN keyboard_shortcuts_set boolean NOT NULL DEFAULT false,
                  ADD COLUMN increased_contrast_set boolean NOT NULL DEFAULT false;
