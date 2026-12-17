-- NULL conserva los registros anteriores sin atribuirlos arbitrariamente al alquiler.
ALTER TABLE "Pago" ADD COLUMN "montoAlquiler" DECIMAL(10,2);
ALTER TABLE "Movimiento" ADD COLUMN "montoAlquiler" DECIMAL(10,2);
ALTER TABLE "AjusteLiquidacion" ADD COLUMN "montoAlquiler" DECIMAL(10,2);
ALTER TABLE "AplicacionCreditoInquilino" ADD COLUMN "montoAlquiler" DECIMAL(10,2);
ALTER TABLE "Pago" ADD CONSTRAINT "Pago_alquiler_valido" CHECK ("montoAlquiler" >= 0 AND "montoAlquiler" <= "monto");
ALTER TABLE "Movimiento" ADD CONSTRAINT "Movimiento_alquiler_valido" CHECK ("montoAlquiler" >= 0 AND "montoAlquiler" <= "monto");
ALTER TABLE "AjusteLiquidacion" ADD CONSTRAINT "Ajuste_alquiler_valido" CHECK ("montoAlquiler" >= 0 AND "montoAlquiler" <= ABS("impactoInquilino"));
ALTER TABLE "AplicacionCreditoInquilino" ADD CONSTRAINT "Credito_alquiler_valido" CHECK ("montoAlquiler" >= 0 AND "montoAlquiler" <= "monto");
