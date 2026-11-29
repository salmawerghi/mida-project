import 'package:latlong2/latlong.dart';

import 'geo.dart';

/// Faut-il envoyer cette position au client (US46) ? Pour ménager la batterie
/// et le forfait : au plus une fois toutes les 10 secondes, quand le livreur
/// a bougé d'au moins 25 m — ou au bout d'une minute, pour que le client voie
/// que la position est toujours à jour.
bool doitPartager({
  required LatLng position,
  LatLng? dernierEnvoi,
  DateTime? envoyeLe,
  required DateTime maintenant,
}) {
  if (dernierEnvoi == null || envoyeLe == null) return true;
  final ecoule = maintenant.difference(envoyeLe);
  if (ecoule < const Duration(seconds: 10)) return false;
  if (distanceMetres(position, dernierEnvoi) >= 25) return true;
  return ecoule >= const Duration(minutes: 1);
}
