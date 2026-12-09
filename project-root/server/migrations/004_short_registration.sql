-- Registration was shortened to: company name, login email + password, PIC name and
-- number, and two bank accounts. The other company details are no longer asked for,
-- so they may be empty. Existing rows keep their values; nothing is deleted.
ALTER TABLE companies
  ALTER COLUMN entity        DROP NOT NULL,
  ALTER COLUMN street        DROP NOT NULL,
  ALTER COLUMN block         DROP NOT NULL,
  ALTER COLUMN province_id   DROP NOT NULL,
  ALTER COLUMN city_id       DROP NOT NULL,
  ALTER COLUMN village_id    DROP NOT NULL,
  ALTER COLUMN phone         DROP NOT NULL,
  ALTER COLUMN company_npwp  DROP NOT NULL,
  ALTER COLUMN owner_name    DROP NOT NULL,
  ALTER COLUMN owner_contact DROP NOT NULL,
  ALTER COLUMN business_type DROP NOT NULL;
