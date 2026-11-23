#!/bin/sh
# Crea una base por NODO y un rol por SERVICIO con acceso solo a sus bases (ADR-0002 D1).
# Se ejecuta una única vez, cuando el volumen pgdata está vacío.
# Los esquemas de tablas NO se crean aquí: cada servicio aplica sus migraciones al arrancar.
set -eu

: "${SEATLOCK_DB_PASSWORD:?}" "${PRICING_DB_PASSWORD:?}" "${BOOKING_DB_PASSWORD:?}" "${BILLING_DB_PASSWORD:?}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  -v seatlock_pw="$SEATLOCK_DB_PASSWORD" \
  -v pricing_pw="$PRICING_DB_PASSWORD" \
  -v booking_pw="$BOOKING_DB_PASSWORD" \
  -v billing_pw="$BILLING_DB_PASSWORD" <<'SQL'
CREATE ROLE svc_seatlock LOGIN PASSWORD :'seatlock_pw';
CREATE ROLE svc_pricing  LOGIN PASSWORD :'pricing_pw';
CREATE ROLE svc_booking  LOGIN PASSWORD :'booking_pw';
CREATE ROLE svc_billing  LOGIN PASSWORD :'billing_pw';

CREATE DATABASE db_seatlock_1 OWNER svc_seatlock;
CREATE DATABASE db_seatlock_2 OWNER svc_seatlock;
CREATE DATABASE db_seatlock_3 OWNER svc_seatlock;
CREATE DATABASE db_pricing_1  OWNER svc_pricing;
CREATE DATABASE db_pricing_2  OWNER svc_pricing;
CREATE DATABASE db_pricing_3  OWNER svc_pricing;
CREATE DATABASE db_booking    OWNER svc_booking;
CREATE DATABASE db_billing_1  OWNER svc_billing;
CREATE DATABASE db_billing_2  OWNER svc_billing;

-- Nadie fuera del dueño puede conectarse (§13.10: sin dependencias ocultas).
REVOKE CONNECT ON DATABASE db_seatlock_1, db_seatlock_2, db_seatlock_3 FROM PUBLIC;
REVOKE CONNECT ON DATABASE db_pricing_1, db_pricing_2, db_pricing_3 FROM PUBLIC;
REVOKE CONNECT ON DATABASE db_booking FROM PUBLIC;
REVOKE CONNECT ON DATABASE db_billing_1, db_billing_2 FROM PUBLIC;
REVOKE CONNECT ON DATABASE postgres FROM PUBLIC;
SQL

echo "skylock: 9 bases y 4 roles creados"
