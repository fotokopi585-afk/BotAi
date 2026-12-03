import vec3pkg from 'vec3';

// vec3 - CommonJS-пакет; достаём класс независимо от формы экспорта
export const Vec3 = vec3pkg.Vec3 || vec3pkg;
