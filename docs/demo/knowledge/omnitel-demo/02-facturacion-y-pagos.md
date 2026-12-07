# Facturación y pagos — OmniTel Demo

| Campo | Valor |
|---|---|
| Código | OTD-FAC-002 |
| Operador | OmniTel Demo (operador **ficticio**) |
| Versión | 1 |
| Responsable | Gerencia de Facturación (ficticia) |
| Vigencia | 2026-12-01 a 2027-12-31 |
| Clasificación | PUBLIC |
| Roles con acceso | AGENT, SUPERVISOR, AI_BOT |
| Canales | WHATSAPP, WEB_CHAT, EMAIL, TELEPHONY |

> **Documento sintético de demostración.** OmniTel Demo no existe. Fechas, valores y recargos son inventados para pruebas del producto.

## 1. Ciclos de facturación

| Ciclo | Fecha de corte | Fecha límite de pago | Suspensión por no pago |
|---|---|---|---|
| Ciclo 1 | Día 1 de cada mes | Día 15 | Día 20 |
| Ciclo 2 | Día 16 de cada mes | Día 30 (o último día del mes) | Día 5 del mes siguiente |

- El ciclo se asigna al activar la línea y aparece en la parte superior de la factura.
- Cambiar de ciclo: una vez al año, por solicitud del titular; el mes del cambio llega una factura con días proporcionales.

## 2. Cómo leer la factura

1. **Cargo fijo**: valor del plan del mes que inicia (se cobra anticipado).
2. **Consumos adicionales**: paquetes comprados, roaming, llamadas internacionales del mes anterior.
3. **Ajustes**: abonos por reclamos aprobados (signo negativo).
4. **Saldo anterior**: valor no pagado de la factura previa.
5. **Total a pagar** y **fecha límite**.

## 3. Canales de pago

- App OmniTel Demo (tarjeta débito, crédito o PSE): el pago se refleja **en línea**.
- Portal omnitel-demo.example: en línea.
- Corresponsales y tiendas aliadas: se refleja en **hasta 2 horas hábiles**.
- Débito automático: se programa desde la app; el cobro se hace 2 días antes de la fecha límite.

## 4. Mora, recargo y reconexión

- Si no se paga antes de la fecha límite se cobra un **recargo de 4.900 COP** en la siguiente factura.
- En la fecha de suspensión se suspenden los servicios salientes (llamadas y datos); se siguen recibiendo llamadas durante 15 días.
- Al pagar el total, la **reconexión es automática en máximo 4 horas**, sin costo de reconexión.

## 5. Factura electrónica y copia

- La factura llega al correo registrado el día del corte y está en la app, sección «Mis facturas», con los últimos 12 meses.
- Para cambiar el correo de envío se requiere validación de identidad (OTD-DAT-010).

## 6. Acuerdos de pago

- Disponibles para deudas **mayores a 150.000 COP** con máximo 60 días de mora.
- Hasta 3 cuotas mensuales sin intereses; la primera cuota se paga al aceptar el acuerdo.
- Mientras el acuerdo esté al día, la línea se reconecta.
- El asesor registra la solicitud; la aprobación la hace el área de Cartera (ficticia) en 1 día hábil.
