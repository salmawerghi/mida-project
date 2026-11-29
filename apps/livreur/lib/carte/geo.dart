/// Calculs de cartes (US41, US46) : distances, durées, estimation d'arrivée.
library;

import 'package:latlong2/latlong.dart';

/// Centre de Tunis : point de départ de la carte quand aucune position n'est connue.
const centreTunis = LatLng(36.8065, 10.1815);

/// Point lu dans la base (`latitude`, `longitude`), `null` s'il manque une coordonnée.
LatLng? pointDepuis(Object? latitude, Object? longitude) {
  double? nombre(Object? v) => v is num ? v.toDouble() : (v is String ? double.tryParse(v) : null);
  final lat = nombre(latitude), lng = nombre(longitude);
  if (lat == null || lng == null) return null;
  return LatLng(lat, lng);
}

/// Distance à vol d'oiseau, en mètres.
double distanceMetres(LatLng a, LatLng b) => const Distance(roundResult: false).as(LengthUnit.Meter, a, b);

/// 840 → « 840 m » ; 1250 → « 1,3 km ».
String formaterDistance(double metres) {
  if (metres < 1000) return '${((metres / 10).round() * 10).clamp(10, 990)} m';
  final km = metres / 1000;
  return '${km.toStringAsFixed(km < 10 ? 1 : 0).replaceAll('.', ',')} km';
}

/// « 1 min », « 12 min », « 1 h 05 ».
String formaterDuree(Duration d) {
  final minutes = (d.inSeconds / 60).ceil().clamp(1, 24 * 60);
  if (minutes < 60) return '$minutes min';
  return '${minutes ~/ 60} h ${(minutes % 60).toString().padLeft(2, '0')}';
}

/// Durée estimée en ville : les rues allongent le trajet d'environ 30 % par
/// rapport au vol d'oiseau, à 20 km/h en moyenne (deux-roues, feux, ralentissements).
Duration dureeEstimee(LatLng de, LatLng vers) {
  const detour = 1.3, metresParSeconde = 20000 / 3600;
  final secondes = distanceMetres(de, vers) * detour / metresParSeconde;
  return Duration(seconds: secondes.round().clamp(60, 24 * 3600));
}
