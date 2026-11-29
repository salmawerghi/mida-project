import { describe, expect, it } from 'vitest'

import { lienCarte, lirePosition, textePosition } from './position'

describe('position du restaurant (US41)', () => {
  it('lit la latitude et la longitude, avec un point ou une virgule', () => {
    expect(lirePosition('36.8782', '10.3247')).toEqual({ position: { latitude: 36.8782, longitude: 10.3247 } })
    expect(lirePosition(' 36,8782 ', '10,3247')).toEqual({ position: { latitude: 36.8782, longitude: 10.3247 } })
  })

  it('accepte une paire collée depuis une carte dans le premier champ', () => {
    expect(lirePosition('36.8782, 10.3247', '')).toEqual({ position: { latitude: 36.8782, longitude: 10.3247 } })
    expect(lirePosition('36.8782 10.3247', '')).toEqual({ position: { latitude: 36.8782, longitude: 10.3247 } })
  })

  it('les deux champs vides : pas de position (facultative)', () => {
    expect(lirePosition('', ' ')).toEqual({ position: null })
  })

  it('refuse une saisie incomplète, hors limites ou inversée', () => {
    expect(lirePosition('36.8', '')).toHaveProperty('erreur')
    expect(lirePosition('abc', '10.2')).toHaveProperty('erreur')
    expect(lirePosition('95', '10.2')).toEqual({ erreur: expect.stringContaining('hors limites') })
    expect(lirePosition('10.3247', '36.8782')).toEqual({ erreur: expect.stringContaining('inversées') })
  })

  it('affiche une position enregistrée et le lien de vérification', () => {
    expect(textePosition({ latitude: 36.8782, longitude: 10.3247 })).toEqual({ latitude: '36.87820', longitude: '10.32470' })
    expect(textePosition(null)).toEqual({ latitude: '', longitude: '' })
    expect(lienCarte({ latitude: 36.8782, longitude: 10.3247 })).toBe(
      'https://www.openstreetmap.org/?mlat=36.8782&mlon=10.3247#map=18/36.8782/10.3247',
    )
  })
})
