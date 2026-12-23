"""Configuration from the environment, and the provider + wallet it describes."""

import os
import subprocess
import time
from collections.abc import Iterable
from dataclasses import dataclass
from functools import partial
from pathlib import Path

import requests
from blockfrost import BlockFrostApi
from dotenv import load_dotenv
from pycardano import (
    Address,
    BlockFrostChainContext,
    ChainContext,
    ExtendedSigningKey,
    HDWallet,
    Network,
)

NETWORKS = ("preview", "preprod", "mainnet")


def demeter_url(network: str, api_key: str) -> str:
    """Demeter's Blockfrost-compatible API, authenticated by the key in the hostname."""
    return f"https://{api_key}.cardano-{network}.blockfrost-m1.demeter.run/api/v0"

_COMPONENT_DIR = Path(__file__).resolve().parents[2]
DEFAULT_ENV_FILES = (
    _COMPONENT_DIR.parent / ".env",
    _COMPONENT_DIR / ".env.local",
    _COMPONENT_DIR / ".env",
)


class ConfigError(Exception):
    def __init__(self, missing: list[str]):
        super().__init__(f"Missing configuration: {', '.join(missing)}")
        self.missing = missing


@dataclass(frozen=True)
class GiftCardEnv:
    """How to reach the chain, decided by the shared ../.env connection seam.

    `indexer_url` set means a local Blockfrost-compatible API; otherwise
    Demeter's Blockfrost-compatible API, which needs `demeter_api_key`.
    `yaci_admin_url` set means that API is a Yaci devnet with a faucet;
    `fund_script` set means another local devnet that funds wallets through
    that Node script.
    """

    network: str
    mnemonic: str
    indexer_url: str = ""
    yaci_admin_url: str = ""
    fund_script: str = ""
    demeter_api_key: str = ""

    @property
    def cardano_network(self) -> Network:
        return Network.MAINNET if self.network == "mainnet" else Network.TESTNET


def load_env(files: Iterable[Path] = DEFAULT_ENV_FILES) -> GiftCardEnv:
    """Read the dotenv files without overriding what is already set.

    Raises `ConfigError`, listing what is missing, if the result is incomplete.
    """
    for path in files:
        load_dotenv(path, override=False)

    def read(key: str) -> str:
        return os.environ.get(key, "").strip()

    network = read("CARDANO_NETWORK") or "preview"
    indexer_url = read("INDEXER_URL").rstrip("/")
    api_key = read("DEMETER_API_KEY")
    mnemonic = read("MNEMONIC")

    missing = []
    if network not in NETWORKS:
        missing.append("CARDANO_NETWORK (one of preview|preprod|mainnet)")
    if not indexer_url and not api_key:
        missing.append("DEMETER_API_KEY (or start a local devnet: INDEXER_URL)")
    if not mnemonic:
        missing.append("MNEMONIC")
    if missing:
        raise ConfigError(missing)

    return GiftCardEnv(
        network=network,
        mnemonic=mnemonic,
        indexer_url=indexer_url,
        yaci_admin_url=read("YACI_ADMIN_URL").rstrip("/"),
        fund_script=read("DEVNET_FUND_SCRIPT"),
        demeter_api_key=api_key,
    )


class LocalBlockfrostContext(BlockFrostChainContext):
    """A Blockfrost context for any Blockfrost-compatible base URL.

    The stock context always appends the `/v0` API version, but a local
    INDEXER_URL such as Yaci Store's `/api/v1` (or Demeter's `/api/v0`) is
    already complete. It also lists
    UTxOs without a page size, and the client stops gathering pages at the first
    one shorter than 100, so a server whose default page is smaller (Yaci Store's
    is 10) would hide the rest.
    """

    def __init__(self, base_url: str, network: Network = Network.TESTNET):
        self._network = network
        self._project_id = "local"
        self._base_url = base_url
        self.api = BlockFrostApi(project_id=self._project_id, base_url=base_url)
        self.api.api_version = None
        self.api.address_utxos = partial(self.api.address_utxos, count=100)
        self._epoch_info = self.api.epoch_latest()
        self._epoch = None
        self._genesis_param = None
        self._protocol_param = None


def create_context(env: GiftCardEnv) -> ChainContext:
    url = env.indexer_url or demeter_url(env.network, env.demeter_api_key)
    return LocalBlockfrostContext(url, env.cardano_network)


@dataclass(frozen=True)
class Wallet:
    signing_key: ExtendedSigningKey
    address: Address


def wallet_from_mnemonic(mnemonic: str, network: Network) -> Wallet:
    """Derive the first CIP-1852 account's base address and payment key."""
    root = HDWallet.from_mnemonic(mnemonic)
    payment = ExtendedSigningKey.from_hdwallet(root.derive_from_path("m/1852'/1815'/0'/0/0"))
    stake = ExtendedSigningKey.from_hdwallet(root.derive_from_path("m/1852'/1815'/0'/2/0"))
    address = Address(
        payment.to_verification_key().hash(),
        stake.to_verification_key().hash(),
        network=network,
    )
    return Wallet(payment, address)


def fund_on_devnet(env: GiftCardEnv, address: Address, lovelace: int) -> bool:
    """Fund an address from a local devnet's faucet: Yaci DevKit's top-up API, or
    the DEVNET_FUND_SCRIPT another devnet publishes, which returns once the
    payment is indexed.

    Returns False, doing nothing, off a devnet.
    """
    if env.yaci_admin_url:
        # Yaci DevKit answers HTTP 500 when a top-up fails, and sometimes never
        # answers at all, both intermittently: bound and retry each attempt.
        for attempt in range(1, 6):
            try:
                response = requests.post(
                    f"{env.yaci_admin_url}/local-cluster/api/addresses/topup",
                    # Yaci's top-up takes whole ADA.
                    json={"address": str(address), "adaAmount": lovelace // 1_000_000},
                    timeout=20,
                )
                response.raise_for_status()
                return True
            except requests.RequestException:
                if attempt == 5:
                    raise
            time.sleep(2)
    if env.fund_script:
        subprocess.run(["node", env.fund_script, str(address), str(lovelace)], check=True)
        return True
    return False
