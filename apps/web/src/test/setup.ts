import '@testing-library/jest-dom/vitest';
import { setRealtimeSocketFactory } from '../realtime/RealtimeContext';

// Las pruebas de interfaz no abren WebSocket reales: sin fábrica, el tiempo real queda "inactivo".
// Las pruebas de tiempo real inyectan su propio doble identificado (FakeSocket en realtime-desktop.test.tsx).
setRealtimeSocketFactory(null);
