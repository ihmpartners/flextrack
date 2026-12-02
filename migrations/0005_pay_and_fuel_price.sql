-- Pay per shift (GBP) and fuel price per litre (pence).
ALTER TABLE shifts ADD COLUMN pay REAL;
ALTER TABLE shifts ADD COLUMN fuel_price REAL;
