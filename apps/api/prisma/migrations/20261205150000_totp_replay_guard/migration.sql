-- Remember the last accepted TOTP time step so a code cannot be replayed within its validity window.
ALTER TABLE "users" ADD COLUMN "mfaLastStep" INTEGER;
