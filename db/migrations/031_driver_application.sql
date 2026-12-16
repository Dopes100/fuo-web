-- Driver application in 5 stages (personal, documents, vehicle, payment, review). Progress is saved as the driver goes,
-- so they can stop and finish later. Submitting does not approve: approval_status stays 'pending' until FUO staff approve.
ALTER TABLE driver_profiles
  ADD COLUMN date_of_birth            date,
  ADD COLUMN country                  text,
  ADD COLUMN city                     text,
  ADD COLUMN vehicle_ownership        text CHECK (vehicle_ownership IN ('own','financed','family','fleet_owner','rental')),
  ADD COLUMN payout_method            text CHECK (payout_method IN ('bank_weekly','bank_instant')),
  ADD COLUMN application_submitted_at timestamptz;
