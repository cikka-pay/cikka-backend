-- Reverse-pickup (return) shipment details booked with Shipway.
ALTER TABLE "returns" ADD COLUMN "reverseAwb" TEXT,
ADD COLUMN "reverseCourier" TEXT,
ADD COLUMN "reverseLabelUrl" TEXT,
ADD COLUMN "reverseShipwayOrderId" TEXT;

-- Shipway status webhooks for returns arrive with this id.
CREATE UNIQUE INDEX "returns_reverseShipwayOrderId_key" ON "returns"("reverseShipwayOrderId");
