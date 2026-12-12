/**
 * Jest para la capa financiera pura (src/data, src/state).
 * ts-jest en entorno Node: sin preset de React Native para evitar conflictos de peers con React 19.
 * Los módulos que dependen de APIs nativas (react-native, expo-*) se mockean por test.
 */
// Zona con horario de verano para que las pruebas de DST sean significativas (México ya no cambia
// de horario). Se fija aquí, en el proceso principal, para que los workers la hereden al iniciar:
// el `process.env` dentro del sandbox de Jest es una copia y no afecta al motor de fechas.
process.env.TZ = 'America/New_York';

/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/__tests__/**/*.test.ts'],
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.jest.json' }],
  },
  moduleNameMapper: {
    // catalog.ts hace require() de logos PNG.
    '\\.(png|jpe?g|gif|webp)$': '<rootDir>/src/__tests__/helpers/fileMock.js',
  },
  clearMocks: true,
};
