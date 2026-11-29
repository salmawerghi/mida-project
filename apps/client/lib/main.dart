import 'dart:async';

import 'package:flutter/material.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import 'auth/service_auth.dart';
import 'carte/service_carte.dart';
import 'config.dart';
import 'dependances.dart';
import 'donnees/service_mida.dart';
import 'pages/accueil_page.dart';
import 'pages/bienvenue_page.dart';
import 'panier/panier.dart';
import 'push/notifications_push.dart';
import 'theme.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  // La session est enregistrée sur le téléphone par supabase_flutter :
  // elle est restaurée (et rafraîchie) au prochain lancement.
  await Supabase.initialize(url: supabaseUrl, publishableKey: supabaseKey);
  final client = Supabase.instance.client;
  // Notifications push (US23) : démarrées sans attendre, l'appli s'affiche tout de suite.
  final push = NotificationsPush(client, roleAttendu: 'client');
  unawaited(push.demarrer());
  runApp(AppMida(
    auth: ServiceAuthSupabase(client, avantDeconnexion: push.oublierAppareil),
    mida: ServiceMidaSupabase(client),
    panier: Panier(),
    carte: const ServiceCarteReel(),
  ));
}

class AppMida extends StatelessWidget {
  const AppMida({super.key, required this.auth, required this.mida, required this.panier,
      this.carte = const ServiceCarteAbsent(), this.theme});
  final ServiceAuth auth;
  final ServiceMida mida;
  final Panier panier;
  final ServiceCarte carte;
  final ThemeData? theme;

  @override
  Widget build(BuildContext context) {
    // Les services sont placés au-dessus de MaterialApp : tous les écrans,
    // y compris ceux ouverts par Navigator.push, y ont accès.
    return Dependances(
      auth: auth,
      mida: mida,
      panier: panier,
      carte: carte,
      child: MaterialApp(
        title: 'Mida',
        debugShowCheckedModeBanner: false,
        scaffoldMessengerKey: messagerPush,
        theme: theme ?? construireTheme(),
        home: StreamBuilder<AuthState>(
          stream: auth.changements,
          builder: (context, _) {
            // Écran racine : accueil si une session est ouverte, sinon bienvenue.
            final connecte = auth.session != null;
            return connecte ? AccueilPage(auth: auth) : BienvenuePage(auth: auth);
          },
        ),
      ),
    );
  }
}
