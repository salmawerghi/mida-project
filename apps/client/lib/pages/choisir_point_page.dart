import 'package:flutter/material.dart';
import 'package:flutter_map/flutter_map.dart';
import 'package:latlong2/latlong.dart';

import '../carte/carte_mida.dart';
import '../carte/geo.dart';
import '../dependances.dart';
import '../theme.dart';
import '../widgets/composants.dart';

/// Point de livraison sur la carte (US41) : le client déplace la carte sous le
/// repère jusqu'à sa porte. Renvoie le point choisi.
class ChoisirPointPage extends StatefulWidget {
  const ChoisirPointPage({super.key, this.initial});

  /// Point déjà placé ; sinon la carte part de la position du téléphone (ou de Tunis).
  final LatLng? initial;

  @override
  State<ChoisirPointPage> createState() => _ChoisirPointPageState();
}

class _ChoisirPointPageState extends State<ChoisirPointPage> {
  final _carte = MapController();
  late LatLng _centre = widget.initial ?? centreTunis;
  bool _prete = false;
  bool _recherche = false;
  String? _message;
  bool _demarre = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_demarre) return;
    _demarre = true;
    if (widget.initial == null) _maPosition(silencieux: true);
  }

  Future<void> _maPosition({bool silencieux = false}) async {
    setState(() {
      _recherche = true;
      _message = null;
    });
    final p = await Dependances.of(context).carte.positionActuelle();
    if (!mounted) return;
    setState(() {
      _recherche = false;
      if (p == null && !silencieux) {
        _message = 'Position indisponible : activez la localisation, ou déplacez la carte à la main.';
      }
    });
    if (p == null) return;
    _centre = p;
    if (_prete) _carte.move(p, 17);
  }

  @override
  Widget build(BuildContext context) {
    final textes = Theme.of(context).textTheme;
    return Scaffold(
      appBar: AppBar(
        backgroundColor: Couleurs.fond,
        title: Text('Point de livraison', style: textes.titleLarge),
      ),
      body: Column(children: [
        Expanded(
          child: Stack(children: [
            Semantics(
              label: 'Carte : déplacez-la pour placer le repère sur votre porte',
              child: FlutterMap(
                mapController: _carte,
                options: MapOptions(
                  backgroundColor: const Color(0xFFE9EEF5),
                  initialCenter: _centre,
                  initialZoom: widget.initial == null ? 13 : 17,
                  onMapReady: () {
                    _prete = true;
                    // position trouvée avant que la carte soit prête
                    if (_centre != (widget.initial ?? centreTunis)) _carte.move(_centre, 17);
                  },
                  onPositionChanged: (camera, _) => _centre = camera.center,
                  interactionOptions: const InteractionOptions(flags: InteractiveFlag.all & ~InteractiveFlag.rotate),
                ),
                children: [...couchesFond(context), if (Dependances.of(context).carte.tuiles) attribution],
              ),
            ),
            // Repère fixe au centre : sa pointe marque le point choisi.
            const IgnorePointer(
              child: Center(
                child: Padding(
                  padding: EdgeInsets.only(bottom: 44),
                  child: Icon(Icons.location_on_rounded, size: 48, color: Couleurs.harissa),
                ),
              ),
            ),
            Positioned(
              right: 16,
              bottom: 16,
              child: FloatingActionButton.small(
                heroTag: null,
                tooltip: 'Ma position',
                onPressed: _recherche ? null : _maPosition,
                backgroundColor: Colors.white,
                foregroundColor: Couleurs.bleu,
                child: _recherche
                    ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))
                    : const Icon(Icons.my_location_rounded),
              ),
            ),
          ]),
        ),
        SafeArea(
          top: false,
          child: Padding(
            padding: const EdgeInsets.fromLTRB(20, 14, 20, 16),
            child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
              Text(
                'Déplacez la carte pour placer le repère sur votre porte : le livreur s\'y rendra directement.',
                style: textes.bodyMedium,
              ),
              if (_message != null) ...[const SizedBox(height: 8), MessageErreur(_message!)],
              const SizedBox(height: 12),
              BoutonRelief(
                libelle: 'Valider ce point',
                onPressed: () => Navigator.of(context).pop(_centre),
              ),
            ]),
          ),
        ),
      ]),
    );
  }
}

/// Ligne « Point sur la carte » d'un formulaire d'adresse (panier, nouvelle adresse).
class ChampPointLivraison extends StatelessWidget {
  const ChampPointLivraison({super.key, required this.point, required this.surChangement, this.actif = true});
  final LatLng? point;
  final ValueChanged<LatLng?> surChangement;
  final bool actif;

  Future<void> _choisir(BuildContext context) async {
    final choisi = await Navigator.of(context).push<LatLng>(
      MaterialPageRoute(builder: (_) => ChoisirPointPage(initial: point)),
    );
    if (choisi != null) surChangement(choisi);
  }

  @override
  Widget build(BuildContext context) {
    final place = point != null;
    return Container(
      padding: const EdgeInsets.fromLTRB(14, 10, 6, 10),
      decoration: BoxDecoration(
        color: place ? const Color(0xFFE3F4EA) : Colors.white,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: place ? Couleurs.succes : Couleurs.bordure),
      ),
      child: Row(children: [
        Icon(place ? Icons.where_to_vote_rounded : Icons.add_location_alt_outlined,
            color: place ? Couleurs.succes : Couleurs.bleu),
        const SizedBox(width: 10),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(place ? 'Point placé sur la carte' : 'Point exact sur la carte',
                style: const TextStyle(fontWeight: FontWeight.w700, color: Couleurs.nuit)),
            Text(
              place ? 'Le livreur sera guidé jusqu\'à votre porte.' : 'Facultatif, mais le livreur vous trouvera plus vite.',
              style: const TextStyle(fontSize: 12, color: Couleurs.texteDoux),
            ),
          ]),
        ),
        TextButton(
          onPressed: actif ? () => _choisir(context) : null,
          child: Text(place ? 'Modifier' : 'Placer'),
        ),
        if (place)
          IconButton(
            tooltip: 'Retirer le point',
            onPressed: actif ? () => surChangement(null) : null,
            icon: const Icon(Icons.close_rounded, size: 20),
          ),
      ]),
    );
  }
}
