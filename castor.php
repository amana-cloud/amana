<?php

defined('CASTOR_USE_CHDIR') || define('CASTOR_USE_CHDIR', true);

// `castor split` copies client/ of main to amana-cloud/client (.gitsplit.yml).
require_once $_ENV['CASTOR_PLUGINS_PATH'].'/all.php';
