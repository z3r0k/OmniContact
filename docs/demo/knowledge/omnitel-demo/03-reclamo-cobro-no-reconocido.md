# Reclamo por cobro no reconocido o duplicado — OmniTel Demo

| Campo | Valor |
|---|---|
| Código | OTD-REC-003 |
| Operador | OmniTel Demo (operador **ficticio**) |
| Versión | 1 |
| Responsable | Coordinación de PQR (ficticia) |
| Vigencia | 2026-12-01 a 2027-12-31 |
| Clasificación | INTERNAL |
| Roles con acceso | AGENT, SUPERVISOR, AI_BOT |
| Canales | WHATSAPP, WEB_CHAT, EMAIL, TELEPHONY |

> **Documento sintético de demostración.** OmniTel Demo no existe. Plazos y montos son inventados; no reflejan normativa vigente.

## 1. Cuándo aplica

- El cliente ve en su factura un cobro que no reconoce (paquete, contenido, llamada internacional, roaming).
- El cliente ve el mismo cobro dos veces en la misma factura (cobro duplicado).
- El cliente pagó dos veces la misma factura.

## 2. Requisitos para radicar

1. Ser titular de la línea y validar identidad (OTD-DAT-010).
2. Número de factura y concepto reclamado.
3. Para pago doble: comprobante de ambos pagos (fecha, valor y canal).

## 3. Procedimiento del asesor

1. Validar identidad.
2. Revisar en la factura el concepto y la fecha.
3. Radicar la PQR tipo «Reclamo por facturación» y entregar el **número de radicado**.
4. Marcar el valor reclamado como **«en disputa»**: ese valor **no se cobra ni genera recargo por mora** mientras se resuelve.
5. Informar el plazo de respuesta (sección 4).

## 4. Plazos (de demostración)

| Caso | Plazo de respuesta | Cómo se devuelve el dinero |
|---|---|---|
| Cobro duplicado en factura | 5 días hábiles | Abono en la siguiente factura |
| Pago doble de la misma factura | 8 días hábiles | Saldo a favor en la cuenta, o devolución a la cuenta bancaria del titular en 10 días hábiles si el cliente lo pide |
| Cobro no reconocido de contenido o paquete | 15 días hábiles | Abono en la siguiente factura y cancelación del servicio |

- Si el reclamo se aprueba, el abono aparece como «Ajuste» con signo negativo.
- Si se rechaza, el cliente recibe la respuesta motivada por correo y puede presentar recurso (OTD-PQR-009).

## 5. Lo que requiere un humano (no lo resuelve el asistente)

- Sospecha de fraude o suplantación (líneas activadas sin autorización, compras que el cliente dice no haber hecho nunca): **escalar** según OTD-ESC-011.
- Reclamos mayores a 500.000 COP.
- Devoluciones a cuentas bancarias: las tramita el área de Cartera; el asistente no pide ni recibe datos bancarios por chat.
