# Soporte técnico básico (móvil) — OmniTel Demo

| Campo | Valor |
|---|---|
| Código | OTD-SOP-008 |
| Operador | OmniTel Demo (operador **ficticio**) |
| Versión | 1 |
| Responsable | Gerencia de Soporte Técnico (ficticia) |
| Vigencia | 2026-12-01 a 2027-12-31 |
| Clasificación | PUBLIC |
| Roles con acceso | AGENT, SUPERVISOR, AI_BOT |
| Canales | WHATSAPP, WEB_CHAT, EMAIL, TELEPHONY |

> **Documento sintético de demostración.** OmniTel Demo no existe. Valores de configuración inventados para pruebas.

## 1. No tengo señal

1. Verificar que el modo avión esté **desactivado**.
2. Reiniciar el equipo.
3. Retirar la SIM, revisar que no esté dañada y volver a insertarla.
4. Revisar si la línea está suspendida por pago (OTD-FAC-002) o por pérdida (OTD-ROB-005).
5. Si otras personas cerca tampoco tienen señal, puede haber una falla en la zona: el asesor consulta el mapa de incidentes y, si existe, informa el tiempo estimado de solución.
6. Si nada funciona, abrir un caso técnico; el tiempo de respuesta es de **24 horas**.

## 2. Internet móvil no funciona

1. Confirmar que los «Datos móviles» estén activados y que el plan tenga datos disponibles (OTD-PLN-001).
2. Configurar el punto de acceso (APN):
   - Nombre: `OmniTel Demo`
   - APN: `internet.omnitel-demo.example`
   - Usuario y contraseña: vacíos
   - Tipo de APN: `default,supl`
3. Reiniciar el equipo.

## 3. Internet lento

1. Verificar si el plan llegó al límite de velocidad reducida (Conecta Ilimitado: 3 Mbps después de 120 GB).
2. Verificar que el equipo tenga activada la red 4G/5G («Tipo de red preferido»).
3. Hacer una prueba de velocidad en un lugar abierto.
4. Si la velocidad es inferior a 1 Mbps con buena señal durante más de 24 horas, abrir un caso técnico.

## 4. No puedo enviar SMS

1. Verificar el centro de mensajes: `+57 000 0000000` (valor de demostración).
2. Verificar que el destinatario no esté bloqueado en el equipo.

## 5. Cuándo escalar

- Fallas masivas reportadas por varios clientes de una misma zona.
- Clientes con equipos de asistencia médica o de seguridad conectados a la línea: atención prioritaria (OTD-ESC-011).
