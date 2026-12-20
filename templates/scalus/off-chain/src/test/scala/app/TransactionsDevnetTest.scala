package app

import org.scalatest.funsuite.AnyFunSuite
import scalus.cardano.address.Address
import scalus.crypto.ed25519.given
import scalus.utils.await

import java.net.URI
import java.net.http.{HttpClient, HttpRequest, HttpResponse}
import java.time.Duration
import scala.concurrent.ExecutionContext.Implicits.global
import scala.concurrent.duration.*
import scala.util.Try

/** Creates and redeems a gift card on a live local devnet. Skipped when none is running. */
class TransactionsDevnetTest extends AnyFunSuite {
    private val env = DotEnv.load()
    private def get(key: String): Option[String] = env.get(key).map(_.trim).filter(_.nonEmpty)
    private val indexerUrl = get("INDEXER_URL")
    private val adminUrl = get("YACI_ADMIN_URL")
    private val fundScript = get("DEVNET_FUND_SCRIPT")
    // With a devnet published, CARDANO_INIT_REQUIRE_DEVNET turns every skip below into a failure.
    private val requireDevnet = get("CARDANO_INIT_REQUIRE_DEVNET").isDefined && indexerUrl.isDefined

    private def requireOrSkip(condition: Boolean, reason: String): Unit =
        if requireDevnet then assert(condition, reason) else assume(condition, reason)

    test("a gift card can be created and redeemed on the devnet") {
        assume(indexerUrl.isDefined, "no local devnet is running")
        requireOrSkip(
          adminUrl.isDefined || fundScript.isDefined,
          "the devnet publishes no faucet (YACI_ADMIN_URL or DEVNET_FUND_SCRIPT)"
        )
        requireOrSkip(
          reachable(adminUrl.getOrElse(indexerUrl.get)),
          "the local devnet in .env is not reachable"
        )
        requireOrSkip(GiftCardScripts.blueprintExists(), "build an on-chain component first")
        val appCtx = AppCtx.fromEnv("Gift Card")
        val txBuilder = Transactions(appCtx, GiftCardScripts.fromFile())

        // One small UTxO for collateral and a large one to spend.
        assert(AppCtx.fundOnDevnet(appCtx.address.encode.get, 10_000_000L))
        assert(AppCtx.fundOnDevnet(appCtx.address.encode.get, 1_000_000_000L))
        eventually("the faucet funds to be indexed") {
            val utxos = appCtx.provider.findUtxos(appCtx.address).await(30.seconds)
            utxos.toOption.filter(_.size >= 2).toRight("wallet not funded yet")
        }

        val card = txBuilder.createGiftCard(5_000_000L) match
            case Right(created) => created
            case Left(err)      => fail(s"create failed: $err")

        // Redeem fails until the indexer has seen the create transaction.
        eventually("the gift card to be redeemed") {
            txBuilder.redeemGiftCard(card.seed)
        }

        val redeemAddress = Address.fromBech32(card.redeemAddress)
        eventually("the gift card to leave the redeem address") {
            val utxos = appCtx.provider.findUtxos(redeemAddress).await(30.seconds)
            Either.cond(utxos.toOption.forall(_.isEmpty), (), "still locked")
        }
    }

    private def reachable(url: String): Boolean = {
        val request = HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofSeconds(5)).build()
        Try(HttpClient.newHttpClient().send(request, HttpResponse.BodyHandlers.discarding())).isSuccess
    }

    private def eventually[A](what: String)(attempt: => Either[String, A]): A = {
        val deadline = 2.minutes.fromNow
        var result = attempt
        while (result.isLeft && deadline.hasTimeLeft()) {
            Thread.sleep(2000)
            result = attempt
        }
        result.fold(err => fail(s"timed out waiting for $what: $err"), identity)
    }
}
