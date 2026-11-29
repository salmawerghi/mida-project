/** Position du restaurant sur la carte (US41) : le livreur y est guidé. */
export interface Position {
  latitude: number
  longitude: number
}

/** « 36,8782 » ou « 36.8782 » → 36.8782 ; `null` si ce n'est pas un nombre. */
function nombre(texte: string): number | null {
  const t = texte.trim().replace(',', '.')
  if (!/^-?\d{1,3}(\.\d+)?$/.test(t)) return null
  return Number(t)
}

/**
 * Lit la saisie (latitude, longitude). Une paire collée depuis une carte
 * (« 36.8782, 10.3247 ») dans le premier champ est acceptée aussi.
 * Les deux champs vides : pas de position (elle est facultative).
 */
export function lirePosition(latitude: string, longitude: string): { position: Position | null } | { erreur: string } {
  let lat = latitude.trim()
  let lng = longitude.trim()
  const paire = /^(-?\d{1,3}[.,]\d+)\s*[,;\s]\s*(-?\d{1,3}[.,]\d+)$/.exec(lat)
  if (paire && !lng) {
    lat = paire[1]
    lng = paire[2]
  }
  if (!lat && !lng) return { position: null }
  const a = nombre(lat)
  const b = nombre(lng)
  if (a === null || b === null) return { erreur: 'Indiquez la latitude et la longitude (par exemple 36.8782 et 10.3247).' }
  if (a < -90 || a > 90 || b < -180 || b > 180) return { erreur: 'Position hors limites : vérifiez la latitude et la longitude.' }
  // La Tunisie : latitude 30 à 38, longitude 7 à 12 (inversion fréquente des deux nombres)
  if (a >= 7 && a <= 12 && b >= 30 && b <= 38) {
    return { erreur: 'La latitude et la longitude semblent inversées : la latitude vient en premier (≈ 36 à Tunis).' }
  }
  return { position: { latitude: a, longitude: b } }
}

/** Texte des champs pour une position enregistrée (5 décimales : environ 1 m). */
export function textePosition(p: Position | null): { latitude: string; longitude: string } {
  return p ? { latitude: p.latitude.toFixed(5), longitude: p.longitude.toFixed(5) } : { latitude: '', longitude: '' }
}

/** Lien pour vérifier la position sur OpenStreetMap. */
export function lienCarte(p: Position): string {
  return `https://www.openstreetmap.org/?mlat=${p.latitude}&mlon=${p.longitude}#map=18/${p.latitude}/${p.longitude}`
}
