package app

import scalus.uplc.builtin.ByteString
import scalus.cardano.address.{Address, Network}
import scalus.cardano.ledger.{CardanoInfo, SlotConfig}
import scalus.utils.await

import java.net.URI
import java.net.http.{HttpClient, HttpRequest, HttpResponse}
import java.time.Duration
import scala.concurrent.duration.*
import scala.sys.process.{Process, ProcessLogger}
import scalus.cardano.node.{BlockchainProvider, BlockfrostProvider}
import scalus.cardano.txbuilder.TransactionSigner
import scalus.cardano.wallet.hd.HdAccount
import scalus.crypto.ed25519.Ed25519Signer
import sttp.client4.DefaultFutureBackend
import sttp.tapir.*
import sttp.tapir.server.netty.sync.NettySyncServer
import sttp.tapir.swagger.bundle.SwaggerInterpreter

import scala.concurrent.ExecutionContext.Implicits.global

// STTP backend required for BlockfrostProvider's HTTP calls
given sttp.client4.Backend[scala.concurrent.Future] = DefaultFutureBackend()

/** Application context holding all configuration and dependencies.
  *
  * Wires together the network connection (via provider), the wallet/signing capabilities, and the
  * gift-card token name. The gift-card scripts themselves are *not* here: each card is parameterised
  * by its own one-shot seed UTxO, so its policy ID and redeem address are computed per card in
  * [[Transactions]].
  *
  * @param cardanoInfo
  *   protocol parameters and network configuration
  * @param provider
  *   blockchain data provider (Demeter or a local devnet)
  * @param account
  *   HD wallet account for address derivation
  * @param signer
  *   transaction signer with private keys
  * @param tokenName
  *   the name of the gift-card token minted/burned
  */
case class AppCtx(
    cardanoInfo: CardanoInfo,
    provider: BlockchainProvider,
    account: HdAccount,
    signer: TransactionSigner,
    tokenName: String
) {
    lazy val tokenNameByteString: ByteString = ByteString.fromString(tokenName)
    lazy val address: Address = account.baseAddress(cardanoInfo.network)
}

/** Factory methods for creating AppCtx for different environments. */
object AppCtx {

    /** Creates an AppCtx from the shared `../.env` (the cardano-init connection seam).
      *
      * The choice of network is driven entirely by `../.env` and `.env.local`; this code never
      * names the tool that wrote the connection details:
      *   - `INDEXER_URL` set (a local devnet is up, e.g. the devnet component's `just dev`) ->
      *     connect to that devnet with the test wallet; no API key needed. Yaci DevKit, which also
      *     publishes `YACI_ADMIN_URL`, gets [[yaciDevKit]]; any other devnet [[localDevnet]].
      *   - `INDEXER_URL` absent -> Demeter's Blockfrost-compatible API, using `DEMETER_API_KEY` +
      *     `MNEMONIC` and `CARDANO_NETWORK` (preview | preprod | mainnet; default preview).
      *
      * @param tokenName
      *   name for the gift-card token
      */
    def fromEnv(tokenName: String)(using Ed25519Signer): AppCtx = {
        val env = DotEnv.load()
        def get(key: String): Option[String] = env.get(key).map(_.trim).filter(_.nonEmpty)

        get("INDEXER_URL") match
            case Some(_) if get("YACI_ADMIN_URL").isDefined => yaciDevKit(tokenName)
            case Some(indexerUrl)                           => localDevnet(indexerUrl, tokenName)
            case None =>
                val apiKey = get("DEMETER_API_KEY").getOrElse(
                  sys.error(
                    "No local devnet is running (INDEXER_URL is unset in ../.env) and " +
                        "DEMETER_API_KEY is not set. Either start a devnet " +
                        "(e.g. `just -f devnet/Justfile dev`) or set DEMETER_API_KEY + " +
                        "MNEMONIC in .env.local (see .env.example)."
                  )
                )
                val mnemonic = get("MNEMONIC").getOrElse(
                  sys.error("MNEMONIC is not set. See .env.example.")
                )
                val network = get("CARDANO_NETWORK").map(_.toLowerCase).getOrElse("preview")
                apply(network, mnemonic, apiKey, tokenName)
    }

    /** Creates an AppCtx for a public network (mainnet / preprod / preview) using Demeter's
      * Blockfrost-compatible API, which authenticates by the key in the hostname.
      */
    def apply(
        network: String,
        mnemonic: String,
        demeterApiKey: String,
        tokenName: String
    )(using Ed25519Signer): AppCtx = {
        val (name, net, slotConfig) = network match
            case "mainnet" => ("mainnet", Network.Mainnet, SlotConfig.mainnet)
            case "preprod" => ("preprod", Network.Testnet, SlotConfig.preprod)
            case _         => ("preview", Network.Testnet, SlotConfig.preview)
        val url = s"https://$demeterApiKey.cardano-$name.blockfrost-m1.demeter.run/api/v0"
        val provider = BlockfrostProvider.create(demeterApiKey, url, net, slotConfig).await(30.seconds)

        val account = HdAccount.fromMnemonic(mnemonic)

        new AppCtx(provider.cardanoInfo, provider, account, account.signerForUtxos, tokenName)
    }

    /** Creates an AppCtx for local development with Yaci DevKit.
      *
      * Uses a hardcoded test mnemonic and connects to a local Yaci DevKit node. No API keys
      * required. Prerequisites: a local Yaci DevKit devnet running (the devnet component's
      * `just dev`, or see https://devkit.yaci.xyz).
      */
    def yaciDevKit(tokenName: String)(using Ed25519Signer): AppCtx = {
        val provider = BlockfrostProvider.localYaci().await(30.seconds)
        val account = HdAccount.fromMnemonic(TestMnemonic)

        new AppCtx(provider.cardanoInfo, provider, account, account.signerForUtxos, tokenName)
    }

    /** Creates an AppCtx for a local devnet other than Yaci DevKit, through the Blockfrost-compatible
      * API at `indexerUrl` (no API key).
      *
      * The slot timing comes from the devnet's `GET {indexerUrl}genesis`, whose `system_start` is
      * the time of slot 0. The test wallet starts empty on such a devnet; fund it with
      * [[fundOnDevnet]].
      */
    def localDevnet(indexerUrl: String, tokenName: String)(using Ed25519Signer): AppCtx = {
        // BlockfrostProvider appends paths that start with `/`.
        val baseUrl = indexerUrl.replaceAll("/+$", "")
        val genesis = ujson.read(httpGet(s"$baseUrl/genesis"))
        val slotConfig = SlotConfig(
          zeroTime = genesis("system_start").num.toLong * 1000,
          zeroSlot = 0L,
          slotLength = (genesis("slot_length").num * 1000).toLong,
          epochLength = genesis("epoch_length").num.toLong
        )
        val provider =
            BlockfrostProvider.create("", baseUrl, Network.Testnet, slotConfig).await(30.seconds)
        val account = HdAccount.fromMnemonic(TestMnemonic)

        new AppCtx(provider.cardanoInfo, provider, account, account.signerForUtxos, tokenName)
    }

    /** Pays `lovelace` from a local devnet's faucet to the bech32 `address`: through Yaci DevKit's
      * top-up API at `YACI_ADMIN_URL`, else the script another devnet publishes as
      * `DEVNET_FUND_SCRIPT` (which returns once the payment is indexed). Returns false, doing
      * nothing, off a devnet.
      */
    def fundOnDevnet(address: String, lovelace: Long): Boolean = {
        val env = DotEnv.load()
        def get(key: String): Option[String] = env.get(key).map(_.trim).filter(_.nonEmpty)

        (get("YACI_ADMIN_URL"), get("DEVNET_FUND_SCRIPT")) match
            case (Some(adminUrl), _) =>
                // Yaci's top-up takes whole ADA.
                val ada = lovelace / 1_000_000L
                val request = HttpRequest
                    .newBuilder(URI.create(s"${adminUrl.stripSuffix("/")}/local-cluster/api/addresses/topup"))
                    .header("Content-Type", "application/json")
                    .timeout(Duration.ofSeconds(20))
                    .POST(HttpRequest.BodyPublishers.ofString(s"""{"address":"$address","adaAmount":$ada}"""))
                    .build()
                // Yaci DevKit answers HTTP 500 when a top-up fails, and sometimes never
                // answers at all, both intermittently: bound and retry each attempt.
                def attempt(n: Int): Boolean =
                    val failure =
                        try
                            val response = HttpClient.newHttpClient().send(request, HttpResponse.BodyHandlers.ofString())
                            if response.statusCode() == 200 then None else Some(response.body())
                        catch case e: java.io.IOException => Some(e.toString)
                    failure match
                        case None => true
                        case Some(reason) if n == 5 => sys.error(s"faucet topup failed: $reason")
                        case Some(_) =>
                            Thread.sleep(2000)
                            attempt(n + 1)
                attempt(1)
            case (None, Some(script)) =>
                val output = StringBuilder()
                val log = ProcessLogger(line => output.append(line).append('\n'))
                val status = Process(Seq("node", script, address, lovelace.toString)).!(log)
                if status != 0 then sys.error(s"devnet funding script failed ($status): $output")
                true
            case _ => false
    }

    // Standard test mnemonic - DO NOT use in production!
    private val TestMnemonic =
        "test test test test test test test test test test test test test test test test test test test test test test test sauce"

    private def httpGet(url: String): String = {
        val request = HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofSeconds(30)).build()
        val response = HttpClient.newHttpClient().send(request, HttpResponse.BodyHandlers.ofString())
        if response.statusCode() != 200 then
            sys.error(s"GET $url failed (${response.statusCode()}): ${response.body()}")
        response.body()
    }
}

/** REST API server for the gift-card service.
  *
  * Built with Tapir for type-safe endpoint definitions and automatic OpenAPI generation. Swagger UI
  * is available at /docs for interactive API exploration.
  *
  *   - `POST /gift-card?lovelace=N` — create a gift card locking N lovelace; returns the tx hash.
  *   - `POST /redeem` — redeem the gift card most recently created by this server.
  *
  * @param ctx
  *   application context with blockchain connection and signing capabilities
  */
class Server(ctx: AppCtx):
    // Load the validators from the interface-contract blueprint. Fails fast with a clear message if
    // no on-chain component has produced ../blueprint/plutus.json yet.
    private val txBuilder = Transactions(ctx, GiftCardScripts.fromFile())

    // The last gift card this server created, so `/redeem` knows which card to redeem without the
    // caller having to pass its seed back. A real frontend would track cards per user instead.
    private var lastCard: Option[scalus.cardano.onchain.plutus.v3.TxOutRef] = None

    private val create = endpoint.post
        .in("gift-card")
        .in(query[Long]("lovelace"))
        .out(stringBody)
        .errorOut(stringBody)
        .handle(createGiftCard)

    private val redeem = endpoint.post
        .in("redeem")
        .out(stringBody)
        .errorOut(stringBody)
        .handle(_ => redeemGiftCard())

    private val apiEndpoints = List(create, redeem)

    private val swaggerEndpoints = SwaggerInterpreter()
        .fromEndpoints[[X] =>> X](apiEndpoints.map(_.endpoint), "Gift Card", "0.1")

    private def createGiftCard(lovelace: Long): Either[String, String] =
        txBuilder.createGiftCard(lovelace) match
            case Right(card) =>
                synchronized { lastCard = Some(card.seed) }
                println(s"Created gift card ${card.unit} at ${card.redeemAddress}: ${card.txHash}")
                Right(s"created ${card.unit} in tx ${card.txHash}; redeem with POST /redeem")
            case Left(err) =>
                println(s"Error creating gift card: $err")
                Left(err)

    private def redeemGiftCard(): Either[String, String] =
        synchronized(lastCard) match
            case None => Left("no gift card to redeem — create one first with POST /gift-card")
            case Some(seed) =>
                txBuilder.redeemGiftCard(seed) match
                    case Right(hash) =>
                        synchronized { lastCard = None }
                        println(s"Redeemed gift card in tx $hash")
                        Right(s"redeemed in tx $hash")
                    case Left(err) =>
                        println(s"Error redeeming gift card: $err")
                        Left(err)

    /** Starts the HTTP server on port 8088 (Swagger UI at /docs). */
    def start(): Unit =
        NettySyncServer()
            .port(8088)
            .addEndpoints(apiEndpoints ++ swaggerEndpoints)
            .startAndWait()
