-- Treasury can also pay by Virtual Account.
ALTER TABLE invoices DROP CONSTRAINT invoices_payment_method_check;
ALTER TABLE invoices ADD CONSTRAINT invoices_payment_method_check
  CHECK (payment_method IN ('RTGS/SKN', 'BI-FAST', 'Virtual Account', 'Giro/Cek'));

ALTER TABLE payments DROP CONSTRAINT payments_payment_method_check;
ALTER TABLE payments ADD CONSTRAINT payments_payment_method_check
  CHECK (payment_method IN ('RTGS/SKN', 'BI-FAST', 'Virtual Account', 'Giro/Cek'));
