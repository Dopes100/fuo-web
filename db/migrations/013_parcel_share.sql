-- Courier: who is on the other end of a parcel trip, and the tracking link shared with them.
-- parcel = {role: 'sending'|'receiving', name, phone, share: ['sms','whatsapp']}
--   sending:   the rider sends; name/phone is the receiver.
--   receiving: the rider receives; name/phone is the sender (where the driver collects).
-- The other person always gets the driver's name, car, number plate and the tracking link when a driver accepts
-- (it cannot be switched off: it stops a parcel going missing). People a ride is booked for get the same.
ALTER TABLE trips ADD COLUMN parcel jsonb;
ALTER TABLE trips ADD COLUMN track_token text UNIQUE;
